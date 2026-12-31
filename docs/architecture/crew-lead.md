# The orchestrator of a project (the "lead" in code)

Every v2 project ([crews.md](crews.md)) has one agent the user talks to about all of its work. On screen it is the project's **orchestrator**. In code it is the project's **lead**, because `orchestrator.ts` is the core's run engine. The plans are [crew-stage-3-build.md](../plans/crew-stage-3-build.md) and [crew-stage-4-build.md](../plans/crew-stage-4-build.md).

**What this doc covers:** its session, its brief, its chat in the app and on the command line, the tools it reads with, tasks it makes and starts within the user's limits, pipelines it puts together for one task, the rule for text from outside, Stop all, questions to the user, the news it is sent, the project's notes, a search in its own chat, reading issues and pull requests, what it and its tasks do on a Git host within the user's permissions, how its tasks follow their pull requests, and a change of its harness at any time.

| File | What it holds |
|---|---|
| `src/bun/crew/done.ts` | `mark_done`, and what keeps a task in Review |
| `src/shared/crew-lead.ts` | the tools' names and descriptions, the mode it runs in, the brief's tag, the block of a harness without the tools, the names `@` knows the folders by |
| `src/bun/crew/lead.ts` | `openLead`, `messageLead`, `followCrewChange`, `deleteCrew` |
| `src/bun/crew/session.ts` | who leads and in which session: `applyChoice`, `applyNext`, `needsNewSession`, `startSession` |
| `src/bun/crew/handover.ts` | the chat until now, for a new session |
| `src/bun/crew/lead-brief.ts` | `composeBrief`, `describeSetup`, the MCP instructions |
| `src/bun/crew/lead-tools.ts` | the tools behind `/mcp/project/:leadTaskId` |
| `src/bun/crew/own-servers.ts` | the MCP servers of the user's own harness settings: their names, and noting what they say |
| `src/bun/crew/lead-config.ts` | the settings file Gemini, OpenCode and Cursor read from its folder |
| `src/bun/crew/lead-permission.ts` | what a harness that asks before it uses a tool is answered |
| `src/bun/crew/tool-block.ts`, `tool-contact.ts` | the tools without MCP |
| `src/bun/acp-mcp.ts` | its server in the session of a harness that speaks ACP |
| `src/bun/crew/start.ts` | `start_task` |
| `src/shared/crew-steps.ts` | the steps it puts together for one task: the argument `steps`, and the graph they make |
| `src/bun/crew/actions.ts` | `message_task`, `stop_task`, `retry_task`, `decide_review`, what of it waits for the user, and what goes on when a hold ends |
| `src/bun/crew/autonomy.ts`, `src/bun/db-core/ops/crew-run-ops.ts` | whether a task starts by itself, the texts from outside, Stop all |
| `src/bun/crew/asks.ts` | `ask_question`, `close_question`, and the answers |
| `src/bun/crew/news.ts` | what it is told without asking |
| `src/bun/crew/memory.ts` | `write_note`, `search_chat` |
| `src/bun/crew/git-read.ts`, `git-authors.ts` | `git_read`, and whose words count as text from outside |
| `src/shared/crew-git.ts` | the permissions, what `git_act` can do and which permission each needs, and the words for it on the card and in the chat |
| `src/bun/crew/git-act.ts` | `git_act` |
| `src/shared/crew-follow.ts`, `src/bun/crew/follow.ts`, `src/bun/db-core/ops/crew-follow-ops.ts` | how tasks follow their pull requests and issues: the words and addresses, the looks and the messages, what was heard and what of it waits |
| `src/bun/crew/task-server.ts`, `task-tools.ts` | the tools the agent of a task gets |
| `src/bun/crew/reach-lead.ts` | `message_orchestrator`: what the agent of a task writes to the lead |
| `src/bun/crew/describe.ts` | a task in words, for the tools and the news |
| `src/bun/crew/keyed-lock.ts` | `withLeadLock`: one thing at a time for each project's lead. `withStartLock`: the same for the tasks it makes |
| `src/bun/db-core/ops/crew-lead-ops.ts` | the writes to `crew_events` and `crew_asks` |
| `src/bun/agent-mcp.ts` | the JSON-RPC half, shared with a pipeline step's tools |
| `src/bun/pipeline-mcp.ts`, `pipeline-mcp-registration.ts` | its token, and how a launch registers its server |
| `src/mainview/components/projects/ProjectConversation.tsx` | the Conversation tab; the chat itself is `ProjectChat` in `RunPanel.tsx` |
| `src/mainview/lib/lead-tool-calls.ts` | which of its tool calls the chat shows |
| `src/mainview/components/projects/ChatTaskCard.tsx` | the card of a prepared task in the chat |
| `src/mainview/components/projects/OwnSteps.tsx` | the steps of such a task under its card, and Save as pipeline |
| `src/mainview/components/projects/ProjectNotes.tsx` | the notes in the Setup tab |
| `src/bun/migrations/111_crew_lead.sql` | `tasks.crew_lead_of`, with one lead per project |
| `src/bun/migrations/112_crew_work.sql` | `tasks.crew_reason`, `tasks.crew_start_key`, `crew_events`, `crew_asks` |
| `src/bun/migrations/113_crew_notes.sql` | `crew_notes` |
| `src/mainview/components/projects/LeadHolds.tsx`, `StopAll.tsx` | what holds it and what waits for the user, above the chat, and Stop all |
| `src/mainview/lib/task-asks.ts`, `card-drafts.ts` | [what tasks ask](#what-tasks-ask), and the answers not sent yet |
| `src/bun/migrations/114_crew_lead_next.sql` | `crews.lead_next` |
| `src/bun/migrations/116_crew_run.sql` | the limits, `crew_outside`, `tasks.crew_held`, `tasks.crew_outside` |
| `src/bun/migrations/117_crew_actions.sql` | `crew_actions`, `crews.max_retries`, `crew_pipelines.lead_reviews`, `tasks.crew_retries` |
| `src/bun/migrations/118_crew_custom_pipelines.sql` | `crews.custom_pipelines`, `crews.max_agents` |
| `src/bun/migrations/119_crew_git.sql` | `crews.git_permissions`, `crews.trusted_authors`, `crew_outside.authors` |
| `src/bun/migrations/120_crew_follow.sql` | `crews.follow`, `crews.max_rounds`, `tasks.crew_follow_off`, `tasks.crew_bot_rounds`, `crew_follows`, `crew_heard`, `crew_posted` |
| `src/mainview/components/projects/ProjectGit.tsx` | the groups Git and Pull requests of the Settings tab |
| `src/mainview/components/projects/TaskFollowing.tsx` | what a task follows, in its Details |

## It is a hidden task

The lead is a row of `tasks` with `crewLeadOf` set to its project. So it has everything a task has: runs, saved events, question cards, a queue for messages, an agent host that outlives the app. What is different:

- `crewId` is null. It takes no place in the project's queue, isn't counted as running, and is left out of the project's task list, `agetor ls`, the TUI and the Git dialog's "existing task" list. A question it asks does mark its project as waiting for the person.
- It works in `<dataDir>/crews/<projectId>/`, a folder that holds at most the settings file of its harness (for Claude, `.claude/settings.local.json`, once the user answered "don't ask again"), with isolation `none` and the mode `ask`.
- Its title is the project's name and follows it.
- `Task.crewLeadOf` is written only at insert, through `createTask`'s internal `leadOf`. No route reaches it.

## Messages

`POST /crews/:id/messages` takes `{text, agent?, model?, effort?, typed?}` and answers `{taskId, runId, pending?}`.

- **The first message makes the lead**, unless `POST /crews/:id/lead` has. That route takes `{agent?, model?, effort?}` and answers the task. The app calls it when the chat opens, because the draft in the box and what is picked beside it are kept on the task. The answer with no harness turned on is `400 {code: "no-lead-harness"}`.
- **`agent`, `model` and `effort` choose who leads**, on both routes. Without them it is Claude Code, else the first harness that is on. Every kind can lead. Another harness starts from its own default model and effort, and another model from its default effort. They can change at any time ([Who leads it](#who-leads-it)).
- **One message at a time for each project** (`withLeadLock`, which the news take too), so two first messages can't make two leads. The unique index is the last word.
- **A message continues the session** when the lead has a live run, or one session that saw the last turn and isn't full. Otherwise it starts one (`startSession`), with the brief and the chat until now in front ([A new session](#a-new-session)).
- `POST /runs/:id/input` on one of its runs goes the same way.
- An archived project takes no messages.
- **From a paired phone** a message needs its unlock window every time. It picks who leads with `POST /crews/:id/lead`, never with a message.
- **`@` paths** name a file as `@<folder>/<path>`, where `<folder>` is the name `crewFileScopes` gives each of the project's folders (the folder's own name, with a number when two are alike). `atPathResolver` in `orchestrator.ts` looks each one up in its folder, because the lead's own directory is empty.

## The chat

The Conversation tab of a project is the lead's transcript and send box. `ProjectChat` is `RunPanelBody` with its `chat` prop, so cards, steering, queued messages, quoting, dictation, drafts and history are the task panel's own. [run-panel.md](run-panel.md#a-projects-chat) says what it leaves out.

- **In the project's header** (`ProjectChatBar`, [crews.md](crews.md#the-header)): the harness, the model and the effort, what the lead is doing, Stop, and the search. A harness that waits for the end of the turn is shown at once, with "after this turn" beside it.
- **In a harness stack** the harness has its position (`1/2`) in the list and on the button, and **Switch to next account** stands beside it, as in the task panel ([harness-stacks.md](harness-stacks.md#switch-to-next-account)). Under the header (`lead-stack`) is a switch that waits for the end of the turn, with Cancel, and what is said while every account is out of quota: the countdown, why each account can't run, **Run now** and **Open Harnesses**. A move that is over is only a line in the conversation.
- **Run now** is `POST /crews/:id/lead/retry` (`retryLead` → `retryOnStackNow`), only for the app. `POST /tasks/:id/start` refuses a lead, and would start the chat over with its first prompt. This makes the retry that waits at once, also on an account at its limit, and the attempts count anew. It also ends the rest after [Stop all](#stop-all), as a message does. It answers 409, with the reason, when nothing waits any more or no account can run, and the countdown goes on.
- **The brief** in front of the first message is folded away in the chat, as an Agent's instructions are, is a `brief›` line in `agetor logs`, and is left out of the message history.
- **Its tool calls are left out** (`dropLeadToolCalls` in `lib/lead-tool-calls.ts`), with their results and the calls it [asks for in a reply](#without-the-tools): it makes one after another, and what comes of them has a line or a card of its own. Settings → General → **Tool calls in the orchestrator's chat** shows them (the preference `orchestratorToolCalls`, `hidden` or `shown`). Questions, plans and files it sends always show, and so do errors of the run. The calls are left out where the panel builds `displayedEvents`, so the search doesn't find them either, and they stay saved. The to-do list is read before that, and **Load earlier messages** goes on to an older page, up to five, while one holds nothing but calls (`fetchPageThatShows`). The iPhone app does the same, with a setting of its own ([companion-ios.md](companion-ios.md#the-screens)). A task's own conversation, the command line and the terminal app show the calls.
- **Reading it is seeing it.** While the tab is open, the lead counts as the open task (`shownLead` in `App.tsx`): no toast and no notification for a reply, and its unread mark is cleared when the chat opens and when it closes.
- **While it isn't**, a new reply puts a dot on the project's row and on the tab, and a question a dot in the warning color, which wins. The notification reads "New reply" or "No reply: the run failed", with the project's name. Opening it leads to the project's chat, never to a task panel.
- **Cmd/Ctrl+F** searches the chat or the tasks, whichever side has the focus.

On the command line, `agetor projects say <ref> <message>` writes to it, `agetor projects chat <ref>` prints the conversation and follows it, and `agetor projects answer <ref>` answers a question it asks (`--skip` skips it). `agetor projects lead <ref>` says who leads, and changes it with `--agent`, `--model` and `--effort`. The terminal app has the conversation too ([crews.md](crews.md#the-terminal-app)).

## Who leads it

`applyChoice` takes what the user picks, before the first message or later.

| Changed | What happens |
|---|---|
| model or effort | at once, as `PATCH /tasks/:id` does. The session stays |
| the account, inside one harness stack | the session is copied to the other account, as for any task ([harness-stacks.md](harness-stacks.md)) |
| the harness, or an account outside the stack | the old session ends, and the next message starts one on the new harness |

- **A turn that is under way ends first.** The pick waits in `Crew.leadNext` (`crews.lead_next`), so a restart keeps it. `applyNext` gives the lead its new harness when the turn has ended, on the way to the news, or before the next message. Picking the harness that leads now takes it back. Between a pick that waits and a scheduled switch to the next account the later one counts (`applyChoice`, `switchLeadAccount`), so there are not two moves when the turn ends.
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

It reads, it makes tasks, and it does things on a Git host through a tool of Agetor's. How the rest is kept from it depends on the harness (`leadLaunchOpts` in `orchestrator.ts`):

| Harness | Limit | Its tools |
|---|---|---|
| Claude Code | `tools` is `Read, Grep, Glob, ToolSearch` (`CREW_LEAD_CLAUDE_TOOLS`), and what is no built-in tool comes from an MCP server. `--tools` and `--allowedTools` in `AGETOR_CLAUDE_ARGS` are dropped for it. `AskUserQuestion` is left out because its question would hold the turn: `ask_question` holds nothing | `--mcp-config` |
| Codex | `--sandbox read-only`, whatever the row's mode says. Codex reads files through its shell, so it keeps the shell, and the sandbox refuses writes and the network. | `-c mcp_servers…` |
| GitHub Copilot | `--available-tools` names `view`, `grep`, `glob`, Agetor's tools and the user's own MCP servers. Nothing else exists for it, and `--deny-tool` names the shell and writing once more | `--additional-mcp-config` |
| Gemini CLI | `tools.core` in its settings file is the whole list of what it has, but for what a policy adds of the user's own MCP servers | the same file |
| OpenCode | its settings file defines the agent `project_lead`, which is denied everything but reading, searching, Agetor's tools, the user's own MCP servers and the project's folders. `.env` files are denied too | the same file |
| Antigravity, fx | they ask before they use a tool, and Agetor answers | ACP `mcpServers` |
| Cursor | the same, and its settings file denies commands and writing | ACP `mcpServers` |
| Rovo CLI | the same as Antigravity. What the user's own Rovo settings allow never asks, and the chat says so (`CREW_LEAD_LOOSE`) | ACP `mcpServers` |

**Where Agetor answers** (`judgeLeadRequest`): its own tools and reading inside the project's folders are allowed, each time once. A request to run, edit, delete or move something is refused. On anything else, such as a file outside the folders, an address on the internet or a search of the web, the user gets the harness's own card. Whose tool it is, is read from the request's own fields: the server and the name have to be exactly Agetor's. Only where a harness sends nothing but a title is that read, and one that holds more than the tool's name is not taken for one of its tools, because the agent may have written the rest. Cursor has no card of its own, so the driver makes the same one (`pickedByPolicy` in `cursor-acp.ts`). The policy is registered per task (`setPermissionPolicy` in `interactions.ts`), again when a restarted core follows the run, and applies before a card is made. Cursor's host answers permission requests by itself for other tasks, and for a lead it leaves them to the core. It runs in the mode `crewLeadMode` names: `ask`, but `askAll` on Antigravity and `agent` on Cursor, where `ask` means something else.

**The settings file** (`writeLeadConfig`) lies in the lead's own folder, so nothing of the user's is touched: `.gemini/settings.json`, `opencode.json` or `.cursor/cli.json`. It is 0600, because Gemini's and OpenCode's hold the token, is written before a launch when it changed, and goes with the folder. A file that can't be written fails the launch, because it is also what limits the harness.

- Gemini reads a folder's settings only when the folder is trusted before it starts, so a lead is launched with `GEMINI_CLI_TRUST_WORKSPACE=true`. (A settings file for the whole system would be the other way in, and Gemini ignores one that root doesn't own.)
- OpenCode 1.x and 2.x read different shapes, so the file is written for the version that runs. A server that runs already reads the file again when it changes. The driver waits until it has (`awaitLeadSetup`), gives it half a second to hand the agent its new tools, and fails the turn when the agent isn't there, because nothing else would keep the turn from changing files.

The project's folders are passed as extra directories to Claude and Copilot, are in the settings files of Gemini and OpenCode, and Codex's sandbox reads everywhere. When the folders change, an idle Claude session is ended, and the next message resumes the conversation with the new ones. A session at work keeps the old ones, and asks before it reads elsewhere. With Claude, "don't ask again" for `Read`, `Grep` or `Glob` ends that for the tool in this project's chat, for good and for every folder ([harness-claude-code.md](harness-claude-code.md)). The chat has no Permissions tab, so the way back is to remove the rule from `.claude/settings.local.json` in its folder.

**Trust.** Claude is only started where the user trusts the folder ([agent-host.md](agent-host.md)). For a lead the question is about the project's folders. Its own folder is empty and made by Agetor, so it is stored as trusted when it is made.

### The harness's own MCP servers

A user may have set up MCP servers in a harness for all their work, such as Linear in Claude Code. An agent has those **and** what the user [connected to the project](connections.md). A task's launch only adds Agetor's server, so nothing is kept from it. For an orchestrator each harness has its own way (`crew/own-servers.ts`, `leadLaunchOpts`):

| Harness | How they get through | A call |
|---|---|---|
| Claude Code | they load by themselves, their tools behind `ToolSearch`. Agetor's own stay loaded (`alwaysLoad`). In a launch that [the hold](claude-extensions.md#the-launch-hold) makes strict there are none | asks, but for what the user's own Claude settings allow |
| Codex | they load by themselves | runs when the tool says it only reads, or the user's Codex config approves it. Codex refuses the rest, because `exec` can't ask |
| GitHub Copilot | `--available-tools` and `--allow-tool` name each server of `mcp-config.json` (`copilotLeadArgs`). A server with the name of a built-in tool, or one Copilot can't parse, is left out: the first would open that tool, the second would end the launch. So is a name whose tools could read as Agetor's, here and in OpenCode | runs without asking |
| Gemini CLI | a policy in its folder (`writeGeminiPolicy`), passed with `--policy` next to the user's own policies, which would otherwise not be read | runs when the tool says it only reads, or the user set `trust` for the server. The rest is not there |
| OpenCode 1.x | `<server>_*` is allowed in the settings file | runs without asking |
| OpenCode 2.x | the same with `ask`, and `execute`, the script tool through which it calls them and which can do nothing else | asks |
| Antigravity, fx, Rovo CLI | they load by themselves | asks |
| Cursor | the same, once the user approved the server in Cursor | asks |

- **What they say is [text from outside](#text-from-outside)**, one entry for each server, or one for all where the harness doesn't say which it was. The user is asked about each once: a server they trusted stays trusted. It is noted from the saved call and its answer (`noteOwnServerCall`), so a restart in between changes nothing, and before any project tool of the lead runs (`ownServersNoted` in `handleLeadMcp`, after reading Claude's transcript to its end). A call the user refused, or the harness by itself, notes nothing.
- **Cursor, Antigravity and Rovo CLI** give a call a title and nothing that tells of a server, so there it is noted when the user allows it on the card (`noteAllowedCall`). A call their own settings let through without asking is not known to Agetor and doesn't count. A request that calls itself reading or searching is allowed by itself only when its arguments name a place in the project's folders (`namesPlace`), because an MCP server's tool can call itself the same.
- **Where a call can't be asked about** (Copilot, Gemini, OpenCode 1.x) the servers are left out of each launch while a text from outside waits for the user's trust: that text could be what wants the call. Codex and the user's own allow rules are not held that way.
- **The same service in both:** the brief and `find_service_tools` say to use the project's, and not to get round what the project's settings turned off. This is a rule in words. The harness's own server has the rights the user gave it there.
- The settings of a project (off, ask, allowed) are about its own services only. The Setup says so under MCP servers, and beside the harness it says which ones use their servers unasked (`CREW_LEAD_LOOSE`).
- **Not covered:** a task on Gemini has only the harness's own servers, because Agetor can't give it one ([below](#acting-in-git)). Copilot's servers from a plugin, and OpenCode's from `OPENCODE_CONFIG` or a remote config, are not read, so an orchestrator goes without them.
- Checked with the real Claude Code 2.1.358, Codex 0.180.0, Copilot 1.0.129, Gemini 0.74.1, OpenCode 1.19.6 and 2 beta, and stand-in servers. Antigravity, Cursor and Rovo CLI are by their documentation and Agetor's stand-ins.

## The tools

The server is `project_tools`, on `POST /mcp/project/:leadTaskId`. The route's policy is `callers: "lead"`: only the token of that very lead opens it ([security.md](security.md)). What a call acts on is the project that task leads, never a value from the request, and the project is read again for every call.

| Tool | Answers |
|---|---|
| `list_setup` | the project's instructions, folders, skills, pipelines, Agents and notes, and what each is for: the text written for this project, else the pipeline's or Agent's own |
| `list_tasks` | id, title, status, what it waits for, who does it, branches and pull requests. By `status` and `search`, 50 at a time, archived ones only when asked |
| `read_task` | one task: what it was asked, what it asks the user, its pipeline's steps with their handoffs, its last answer, the files it changed, and with `lines` what it changed in them (of one `file`, or as far as 60,000 characters go) |
| `start_task` | the id of the task it made, and whether it started ([Starting tasks](#starting-tasks)) |
| `message_task`, `stop_task`, `retry_task`, `decide_review` | that it is done, or waits for the user, or why it can't be ([Managing tasks](#managing-tasks)) |
| `mark_done` | that a finished task is in Done, or what keeps it in Review ([When a task is done](#when-a-task-is-done)) |
| `ask_question`, `close_question` | that the card is on the screen, or gone ([Questions](#questions)) |
| `write_note` | the id of the note it wrote, or that one is gone ([Notes](#notes)) |
| `search_chat` | old messages of the chat ([Old messages](#old-messages)) |
| `git_read` | issues and pull requests ([Reading Git](#reading-git)) |
| `git_act` | what it did on the Git host, or that it waits for the user ([Acting in Git](#acting-in-git)) |
| `find_service_tools`, `use_service_tool` | what the MCP servers the user connected can do, and what one answered ([connections.md](connections.md#what-agents-get)) |
| `browser_open`, `browser_look` | a web page, in words and pictures ([Looking at pages](#looking-at-pages)) |

- A task of another project, or of none, is "no task with that id".
- **What an agent wrote is fenced.** In `read_task` the prompt, answers, handoffs, questions and paths stand between two markers with a random token, as a helper's results do ([pipelines.md](pipelines.md)). Only the title, the state, the branch and the pull requests stand outside, cut to one line.
- When the tools can't be registered, for example because the CLI is too old, the chat gets a line with the reason and the lead starts [without them](#without-the-tools).

### Without the tools

A harness can start and never load the tools: a policy of the user's company forbids MCP servers, or the CLI is too old. Then the lead asks for them in its replies. It ends a reply with a block, and the core runs the calls and sends the answers as news:

```
<project_tools>
[{"tool": "list_tasks", "arguments": {}}]
</project_tools>
```

- **How it is noticed.** Every request to the lead's route marks the harness as connected (`tool-contact.ts`). When a turn has ended well and none came since the launch, the lead is told once in that session that its tools did not load, with the description of each. It can also say so itself, with an empty block: the brief tells it to. OpenCode 2.x keeps its connection between turns, so there only the empty block counts. After a restart nothing is known and nothing is said.
- **Only the end of a reply counts** (`parseToolBlock`), so talking about a block asks for nothing. At most 16 calls fit in one.
- **Once for each reply.** The answers are saved as the event `tool-answers:<run>`, and a reply that has one is not read again. A block written just before the app closed is read at the next start.
- **A block that can't be read** is answered with the description again, three times in a row at most.
- **It takes more turns,** and each of them counts as a reply, with its notification.
- In the chat the block, and the news that answers it (`isToolAnswers`), are left out like any [tool call](#the-chat). A block that is empty or can't be read stays, because it may be all that says why no answer comes. While tool calls are shown, the block is one line, "Asked for list_tasks", with what it wrote behind a fold (`ToolRequestBlock`).

## Starting tasks

`start_task` makes an ordinary task of the project. Whether it starts by itself is the user's to say, in Settings → Orchestrator → New tasks start (`Crew.autonomy`):

- **`run`** starts it at once, unless something [holds it](#what-holds-a-task). A new project has this.
- **`propose`** leaves it in Backlog, and the user starts it with Run on its card. A project made before there was a choice has this.

- **What it takes:** `key`, `title`, `brief`, `reason`, `repositories` (`{path, base?}`, each a folder of the project, by its path or by the name `@` knows it by), `pipelineId`, `agentId` or `steps`, `skills`, `issue`, `replaces`. A refusal says what would work.
- **The same `key` never makes a second task** in a project. While nobody has started the task, the call answers with it and tries again to start it. After that it is refused. The unique index on `(crew_id, crew_start_key)` is the last word.
- **What it runs on** is a pipeline or an Agent attached to the project, or [steps of its own](#steps-of-its-own). In a project with neither, it is the lead's own harness, model and effort. The task's harness, model and mode then come from there, as for any task.
- **Always a worktree**, over one repository or several. At least one folder has to be a Git repository. One without Git comes along as a reference to read.
- **The base** is the branch the call names, else the folder's own setting, else the default branch, as the remote has it now (`freshBase` in `worktree.ts` fetches it). When the remote can't be reached, or there is none, it is the local branch, and the answer says so.
- **The prompt** is the brief, then a line with the skills to use, then the project's instructions under "For all work in this project:" and its notes under "Notes on this project:", with a paragraph about [Git](#acting-in-git) and one about [writing to the lead](#messages-from-tasks) between them (`taskPrompt`). It is never marked as typed by the person.
- **`issue`** is the address of the issue the work is about. It is kept as the task's `issueUrl`, and refused when it belongs to none of the task's repositories ([issue-tasks.md](issue-tasks.md)).
- **`replaces`** archives a task it prepared before that nobody has started.
- **On the task:** `crewReason` is why it exists, shown under its card and in Details. A task with a reason was made by the lead.
- **The answer** says what became of it: started, in line, or held and why. It waits 10 seconds for a start. One that takes longer, as a big checkout does, goes on, and if it fails, that is news. A failure in the answer is not told a second time (`alreadyKnown`).
- **In the chat:** the core writes a `crew-task: {taskId, title}` status line on the lead's run. The app draws the live card of the task there (`ChatTaskCard`, the card of the Tasks panel), and `agetor logs` a line with the command that starts it. A task that is archived or deleted leaves its title.

## Steps of its own

When work needs several Agents and no pipeline fits, the lead puts steps together for that one task, from the Agents of the project (`steps` of `start_task`). `composeSteps` makes a pipeline graph of them, and the task runs it as any pipeline task does, with a `pipelineId` that begins with `custom:` and the name "Custom pipeline" (`createTask`'s `customPipeline`, [pipelines.md](pipelines.md#sending-a-finished-run-back-and-pipelines-that-were-never-saved)).

- **A step** has a `name`, `instructions` and an `agentId`, or `review: true` for one where the user looks at the work. `after` names the steps it comes after, all of which have to be done. Left out, it is the step before it in the list, and an empty list starts the step at once. Steps that start together run side by side, in one checkout.
- **`returnsTo`** gives the work back to an earlier step, for a step that checks. The step then needs exactly one step after it, and its agent chooses between the two by their labels.
- **`helpers`** are Agents of the project that the step may give parts of its work to ([Delegation](pipelines.md#delegation)).
- **What could never finish is refused** with what would work: two steps that wait for each other, a review with no Agent's step before it, or a return after which a step would wait for one that isn't done again.
- **The user's setting** is `customPipelines`: `allowed`, `ask`, which holds such a task as `custom`, or `off`, which refuses the steps. `maxAgents` is the limit on Agents in one task. It counts the steps before the task starts, and steps and helpers together when a step asks for more helpers. The command line can only make both stricter.
- **In the chat** the steps stand under the card of the task, each with its Agent and, opened, its instructions (`OwnSteps`). **Save as pipeline** makes a pipeline of them, and attaches it to the project unless the user says no. Until somebody changes that pipeline, "Saved as …" stands there instead (`sameSteps`). The task's pipeline screen has the same button.
- **The third task with the same steps** (`stepsShape`: the same Agents in the same order) gives the lead a line in the answer, so that it tells the user about Save as pipeline.

## What holds a task

Nothing starts while the lead rests, after [Stop all](#stop-all) or because it is off; turning it on again looks at what waits. Else `crew.decideStart` decides in one write, under `withStartLock`, so two calls can't both take the last start. The first of these that is true keeps the task in Backlog, with the reason in `crew_held`:

| `crewHeld` | When | What lets it go |
|---|---|---|
| `outside` | the lead has read a [text from outside](#text-from-outside) that nobody trusted | the user trusts it |
| `custom` | its [steps are its own](#steps-of-its-own), and the project asks first (`customPipelines`) | the setting `allowed` |
| `agents` | it has more steps with an Agent than `maxAgents` | a higher limit |
| `starts` | it has started `maxStarts` tasks since the user last wrote | a higher limit. A message from the user starts the count again, for what it makes next |
| `quota` | an account the task would use has only `quotaReserve` percent left in one of its limits (`quotaWithinReserve`, from the last reading). An account without a meter holds nothing | another reserve |

- **No limit is set** unless the user sets one. The limit on tasks at once (`maxParallel`) is the project's [queue](crews.md#the-queue), which is no hold: a task in line starts by itself.
- **Run is the user's OK**, whatever holds the task. Its card says "Waits for your OK", its panel says why, and the project counts it as waiting for them. In the chat, "3 of 10 started" shows how far the count is.
- **From a paired phone** the yes is a signature over what the task will do: its words, why, its steps, its folders and what it runs with ([remote-gateway.md](remote-gateway.md#managing-from-a-phone)).
- **From the command line** a held task can't be started: `POST /tasks/:id/start` and a pipeline's restart answer `403 {code: "desktop-only"}`. Any agent can run `agetor`, so there it would be no OK. A held task stays held for it in another status and in the archive too (`waitsForYes`), it can't delete a project that has one, because the hold would go with it, and it can't change what the task runs, which may wait in line with the user's yes. A phone can't move such a task or delete its project either. For the same reason only the app sets the limits and changes `propose` to `run`, and only a message from the app or the phone starts the count again.
- The mark counts only while nobody has started the task (`heldFor`).

## Managing tasks

What the lead does with a task that exists. Each tool plans first what the call comes down to as the task stands now (`planOf` in `actions.ts`), and a refusal says why and what would work.

| Tool | Does |
|---|---|
| `message_task` | writes to the agent of the task, in its own session: it joins the turn that is going on, waits for the next one on a harness that can't take it in the middle, or a finished task goes on. In a pipeline the step at work gets it, named by `step` when there are several, also while another one is blocked or waits at a review. A finished pipeline is entered again at the named step (`sendBackPipeline`) |
| `stop_task` | ends the task, or takes it out of the line. Never held |
| `retry_task` | runs a task again that failed, was stopped, was interrupted or could not start, or goes on with a pipeline that is blocked or was stopped (`retryPipelineStep`) |
| `decide_review` | accepts or returns the work at a human step, only in a pipeline whose reviews the user [handed over](#reviews) |

- **What it may not do by itself waits on a card** above the chat, with the exact words, and with the buttons Send, Try again or Allow, and Don't. `crew.decideAction` decides in one write, and what waits is a row of `crew_actions` (`Crew.actions`). These hold an action:

| `held` | When |
|---|---|
| `outside` | the lead has read a text nobody trusted. Holds everything here, because a message is a way for its instructions to reach an agent that can change things |
| `user` | the project is set to `propose`, and the action has an agent go to work |
| `retries` | it tried this task `maxRetries` times since the user last wrote. An answer to a step whose own handoff was `blocked` tries nothing again |
| `starts`, `quota` | as for a [new task](#what-holds-a-task). Waking a task counts as a start |

- A message that joins a turn, and a decision at a review, begin no work of their own, so only `outside` holds them. One that waits for the turn to end does (`joinsTurn`: Codex, Cursor, Copilot, Rovo and OpenCode 1.x): it begins another turn, so it counts as a start and is held like one.
- **One of a kind for each task:** a newer message takes the place of the one that waits.
- **A yes does it now** (`POST /crews/:id/actions/:actionId` with `{allow}`, in the app, or signed on a paired phone), whatever limits the lead, and counts for no limit. If it can't be done any more, the card says why and the lead is told. A no is told too. When the hold ends, because the user trusts the text, lifts a limit or sets the project to `run`, the lead's own way is tried again (`release`).
- **What has no point any more goes away:** a retry of a task that works again, or a decision at a review that is over (`closeOutdated` in `news.ts`).
- **A task the user [moved to another project](crews.md#moving-a-task)** is no longer the lead's: its tools don't find it, and what waited on a card for it is gone.
- **The limit on tasks at once holds here too.** A task in line starts by itself, but a session that goes on has no place in that line. So a message that wakes a task, and going on with a pipeline, are refused while the project is full.
- **Never as the user's words.** A message is not marked as typed, the task shows the line "The orchestrator of the project sent this message.", and one that begins with a slash is refused, because it would be a command of the harness. What the task writes after a message that was allowed while a text was open counts as text from outside, until the user trusts all of them.
- An answer waits 10 seconds. What takes longer goes on, and is told only if it fails. The end of a task it stopped itself is no news.

### Messages from tasks

The agent of a task can write to the lead while it works, with the tool `message_orchestrator` (`reachLead`). So a plan that does not fit is decided before the work is done, and the user can follow the work: they tell the lead what they want to hear, it writes that into the brief or into a message, and the agent reports then. Nothing watches the progress of a task by itself: an agent writes when it was asked to, or when something has to be decided.

- **Who has it:** a task of the project and each step of its pipeline, on every harness that takes the [tools of a task](#acting-in-git), so not on Gemini. A helper has not: it reports to its step. It is there only while somebody can read it (`hasEar`): the lead is on and was talked to before. A Claude session that began before that has no such tool until it starts anew. An agent that still knows the tool when the lead is off is told that nobody reads it (`McpServer.gone`). The tasks the lead makes are also told of it in their prompt (`REACH_RULES`).
- **It returns at once.** The message is [news](#news) of the kind `message`, with the name of the step and how to answer that step, so it waits while the lead works and survives a restart. The lead answers with `message_task`, which joins the turn of the agent, or is its next turn on a harness that can't take one in the middle. A pipeline waits for that next turn before it goes on ([pipelines.md](pipelines.md)).
- **An agent that can't go on without the answer** ends its turn and says so. A step ends with a handoff that is `blocked`, so nobody reminds it of one, and the pipeline goes on when the lead writes to that step. In a project set to `propose` an answer that has an agent go to work waits on a card. A step whose work goes back to a review can't wait like that: it is told to put the question in its handoff.
- **Limits** (`LEAD_MESSAGE_LIMITS`): 4,000 characters, and 20 messages in one run. The same words are saved once in a run (`crew.saveTaskMessage`). An answer that begins another run counts as a start, so `maxStarts` ends a talk that goes round. Without that limit, which is how a project begins, nothing does but the user.
- **A stopped agent is not heard.** When its task was stopped after it wrote, the lead is told so, and not to have it go on by itself.
- **What a task writes that worked on [text from outside](#text-from-outside)** counts as such text here too, before the lead reads it. What an agent read with its own shell, `gh` for one, is not known to Agetor and doesn't count.
- While the lead rests after Stop, the message is kept, and the agent is told not to wait.

### Reviews

A human step is the user's. `CrewPipeline.leadReviews`, the switch in the pipeline's dialog in Setup, hands those of one attached pipeline to the lead, for the tasks of this project. Only the app may turn it on.

- **The lead is told** that a review waits for it, reads the task, and decides with `decide_review`. A return starts the step before afresh. Its comment reaches the next agent under `## Review feedback`, as the word of another agent ([pipelines.md](pipelines.md#11-human-steps-pause--review-gates)), and the history says who decided (`PipelineHumanDecision.by`).
- **Nobody is alerted** then: the event `pipeline` carries `leadReviews` (`crews.leadReviews`). While the lead rests, was never spoken to, or has read a text nobody trusted, it does not, and the user is asked as always. `leadDecides` in `lib/crews.ts` is the same rule for the screen. They can decide first at any time.
- **The other reviews stand above the chat**, with what the step before handed over, Accept, and Review for the whole of it.

### When a task is done

A project that goes on for long would fill Review with work nobody has to look at any more. So the lead reviews each task that has finished: it reads what was asked, the answer and the lines that changed (`read_task` with `lines`), has the task go on when something is wrong, and moves it to Done with `mark_done` when it is right and nothing is left to do. A task whose pull requests are all merged still gets there [by itself](#following).

- **The brief says so, and the news too.** While finished tasks stand in Review, each message with news ends with a line about it (`REVIEW_THEM`), because the session of an orchestrator can be older than the brief that says it.
- **What the lead judges, and what is checked** (`done.ts`). Whether the work is right is the lead's to say, in `reason`, which the task shows, or the last step of its pipeline: "The orchestrator of the project reviewed this task and marked it as done: …". The core refuses a task that is not in Review, works, waits in line, asks something, has a pipeline that is not finished or a card that waits for the user.
- **Work that is not merged stays in Review:** an open pull request, one whose state can't be read, changes in the task's checkout that are in no merged pull request and not on the default branch, more work after the merge, or changes Git can't tell (`TaskDiff.unknown`). The Git host is asked at that moment (`pullStates`), so it doesn't depend on `Crew.follow`. With `unmerged` the lead says that this is right, because the user is done with it or other work took its place. When its pull request is closed after that, the task stays in Done and nobody is asked about it (`wasMarkedDone`).
- **While a [text from outside](#text-from-outside) is open** nothing is marked as done, because that text could be what says that the work is right. After [Stop all](#stop-all) neither.
- **Nothing is deleted or archived.** The checkout, the branch and the conversation stay, an idle Claude session ends as when the user moves the card, and a message to the task has it go on.

## Text from outside

An issue, a comment or a diff can be written by anybody, and one can hold instructions meant for the agent that reads it. Fences ask an agent not to follow them. This rule doesn't depend on the agent: **after the lead has read a text the user has not trusted, nothing it does starts work or stays behind.**

- **What counts:** the words of somebody who can't write to the repository, when `git_read` answers with them ([whose words](#whose-words-count)), the pages of a site on the internet that the lead [looked at](#looking-at-pages), what a [connected service](connections.md#text-from-outside) answers unless the project trusts it, and what a task writes when it worked on such a text (`worksOnOutside`). That is a task made or written to while a text was open, one that read some itself or is for an issue nobody trusted yet, and one the user made from an issue. The title of the last is the issue's, so wherever the lead reads it, it is told that this is no instruction (`titleOf`).
- **It is noted before it is handed out** (`noteOutside`), in `crew_outside`, with a digest of its words. The same text is asked about once. A new comment makes it another text, but an issue that was closed or a check that ended doesn't. A task is one entry, whatever it writes. When the user trusted that and the task reads another text later, they are asked again.
- **While one is open:** each new task is held, in `propose` too, everything it sends to a task, decides, does in Git or changes in a connected service waits on a card, and `write_note` is refused, because a note goes into every later task. `mark_done` is refused too. The lead is told so with the text, and in `list_setup`.
- **Trust it**, in the notice above the chat, starts what was held for it and does the actions that waited (`POST /crews/:id/trust`, in the app, or signed on a paired phone that may operate). It names what was read, with its address and who wrote it. **Always trust** beside it takes the author's words for good, in this project.
- **What trusting covers:** with no text left open, the tasks made or written to because of one count as trusted too (`tasks.crew_outside` 2). A task that read some itself (1) doesn't: the user has not seen what that was, and is asked about its report.
- **It stays with the session.** Another message from the user doesn't trust anything, because the text is still in what the agent remembers.

## Stop all

**Stop all**, in the header of the Tasks panel or on the board, and `agetor projects stop <ref>`, ends every task of the project, empties its line and ends the lead's turn (`stopEverything`). Then the lead rests (`pausedAt`): it is sent no news, and `start_task` and the tools that act on a task are refused, except `stop_task`, until the user writes to it or answers a card. What works is ended at once, and the messages that wait for a task go to its tray (`stopTaskAndQueue`), so none of them starts it again. A start that was under way, which can take minutes while it fetches a branch, is waited for behind that, and ended too. What the user ran again meanwhile is left alone. The tasks are in Ready, with their sessions, and go on when they are run again.

## Questions

`ask_question` shows a card with up to four questions, each with options, text, or both, and returns at once. `AskQuestionsRequest.source` is `"crew"`. (It isn't called `ask_user`, because Gemini drops any tool of that name when nobody sits at its terminal.)

- **No turn waits for it.** The lead works on, the user can write to it, and the card outlives the turn, Stop and the app: it is a row of `crew_asks`, and `showOpenAsks` puts the open ones back at boot. `cancelPendingForTask` leaves it alone.
- **The answer is news.** `POST /ask-questions/:id/answer` closes the row and saves the answer as an event in one write (`crew.closeAsk`). The answers have to fit the questions, else the route answers 400 and the card stays. `{skip: true}` is told as skipped.
- **`close_question`** takes a card back. An archived project's cards go off the screen and come back with it.

## What tasks ask

A question, a permission request, a plan or a trust card of any task of the project stands above the chat too, with the title of the task and Open task beside it, so nobody has to open the task to answer (`Ask` in `LeadHolds.tsx`). It is the card of the task panel (`InteractionCard`), and the answer goes to the task the same way.

- **Where they come from.** `useTaskAsks` reads `GET /interactions/pending`, the list the phone has, when the chat comes on the screen, when a card opens or closes, and when a task's number of open cards changes. A step's card is named after the pipeline's task, with the step. Archived tasks and other projects are left out.
- **One place at a time.** While the task is open its panel has the card, and the chat doesn't. What was chosen or typed and not sent goes along (`useCardDraft`), and is forgotten when the card closes.
- **What comes meanwhile doesn't disturb.** The card that is being answered stays where it is, above the chat and in it ([run-panel.md](run-panel.md#answering-while-messages-come)).
- **Answered in one place, gone in the other**, also when the CLI or a phone answered it, or the task was stopped.
- **No toast** says that such a task waits, or that its pipeline needs a review, while its project's chat is on the screen, where the toast would lie over the buttons. The OS notification comes as always. The Conversation tab has its dot for these cards too.
- **The lead can't answer them.** Its news says what is asked, and that the user has the card in front of them, so it does not ask the same again.
- With the orchestrator off there is no chat, and the cards are in the tasks only.

## What waits can be talked about

**Chat about it** on each card above the chat, and under a task that waits for Run, quotes the card in the message to the orchestrator ([run-panel.md](run-panel.md#chat-about-a-card)). The card stays open: the lead waits for none of them, and what a task asks is answered on its card. The cards find the message box through `useMessageTarget` (`chatAbout`), so with the orchestrator off they have no such button.

The quote is part of the user's own message, which nothing marks as text from outside. So the words of a stranger stay out of it: an issue, a pull request or a comment is named by its address and not by its title, a comment that waits by who wrote it and where, an act held as `outside` by what it is, and what a task on such a text (`worksOnOutside`) asks by the task alone.

## News

The lead is told what happened without asking: a task finished, failed, was stopped or could not start, a pipeline is done, blocked or waits at a review, a task asks the user something, its agent [wrote to the lead](#messages-from-tasks), the user answered a card, an action it asked for came to nothing, or something happened on a [pull request](#following).

- **Read from the state, not from the event.** `newsOf(task)` lists everything there is to tell about a task as it stands, and each piece has a key (`run:<id>`, `review:<task>:<start>:<seq>`, …) that is unique in `crew_events`. A global event only says which task to look at. So looking twice saves nothing twice, and `initCrewNews` finds what a crash or a closed app missed by looking at every task.
- **When it is sent.** As one message for everything that is owed, about 2 seconds after the last look, and only while the lead is idle. A lead whose turn the user stopped is told nothing until they write again or answer a question of its. After a message could not be sent, the next thing that happens on a card, or a message of the user, tries again (`tellNew`). An archived project's lead is told nothing, and neither is one that rests after [Stop all](#stop-all).
- **What is over is dropped.** A message from a task is only when the task was deleted or left the project. Each other event is described from the task as it is when the message is written. A task that runs again, or a block that was cleared, says nothing.
- **Once each.** Events are claimed into a batch before the message is handed over, and the message carries the batch's id (`<project_news id="…">`). `settle` looks the message up in the lead's queue: read, the batch is delivered; never queued, its events are free again. With no turn left that could confirm it, a message that was handed over counts as read.
- **Not before the first message.** What happened earlier is saved as delivered (`forgetTheOld`): the brief says how to look.
- **A new session gets them too.** News that comes when the session is full or another harness has taken over starts the new session, with the brief in front. No `@` in it is looked up.
- **A failed send isn't repeated** by the clock. The next event, or the user's next message, tries again.
- **The message** is `<project_news id="…">`, one line for each event, then the details with what agents wrote fenced, the open tasks, a word about the ones [in Review](#when-a-task-is-done), and `</project_news>`. The app shows the lines, with the rest behind a fold (`ProjectNewsBlock`), and it heads no section of its own. `agetor logs` shows them as `news›`. It is left out of the message history.

## Notes

What later work has to know: a decision, a preference, a pitfall. `Crew.notes` holds them, oldest first. The lead writes them with `write_note`, and the user in the Setup tab or with `agetor projects notes <ref> [add | edit | rm]`.

- **Each note is written by itself** (`crew.writeNote`), never the list as a whole, so the user and the lead can write at the same time. `byLead` says who wrote it last. In Setup several can be open to be written, and saving or removing one leaves the others as they are.
- **Who reads them:** the lead, in its brief and in `list_setup`, and every task it prepares. A task keeps the notes it was made with. The orchestrator is not told when the user changes one.
- **Limits:** 2,000 characters for one, 100 notes and 20,000 characters for a project (`CREW_LIMITS`), because every task carries them all. Over a limit the write is refused, and the lead is told to shorten. It writes none while it has read a [text from outside](#text-from-outside) that nobody trusted.
- **In the chat** a note it writes leaves the status line "New project note: …" or "Changed a project note: …", so the user sees what it keeps.
- `PUT /crews/:id/notes/:noteId` takes `{text}` and makes the note or writes it again. `DELETE` takes it away.
- A write to a project is sent to every window (the global event `crew`), so a note written meanwhile shows.

## Looking at pages

While its agents may use the [browser](browser.md#agents), the lead has `browser_open` and `browser_look` (`crew/lead-browser.ts`), on the tabs of the project. A page the user has open there in one of their profiles it sees once they [share it](browser.md#the-users-accounts). It can look at a preview, a page somebody named or an app a task runs, with pictures. It can't click or type: trying something out is work for a task. The brief names the tools only while they are there, and says that tasks can run phone apps while this computer has [devices](devices.md#agents) for it. The lead has no tools for those itself.

What stands on the internet is [text from outside](#text-from-outside), one for each site, whatever its pages say today. An address can also carry away what the lead knows. So while any such text waits for the user's trust, it opens only pages on this computer or in this network, and sites the user trusts. A task is not held for pages it opens, because Agetor can't see what its shell reads either.

## Old messages

`search_chat` finds the messages of this chat that hold every word it is given, newest first, ten at a time (`runs.searchChat`), and with `around` shows one in full with five before and after it (`runs.chatAround`). It covers what the user wrote, the lead's answers and the news. The brief is left out. The search runs in the database worker, page by page, over the runs of the lead's own task only, and every read is bound to one run by `idx_run_events_run`. What it returns is fenced, because the news quotes tasks.

## Reading Git

`git_read` lists the issues or pull requests of one repository, or shows one: `issue` with its comments, `pull` with its comments, reviews, comments on lines, checks and whether it merges, `diff` with what it changes. It works on GitHub, GitLab and Bitbucket.

- **The core asks**, through `git-host.ts` and with the account the user connected, as the Git dialog does. The lead never sees a token.
- **Only the project's repositories**, named by their folder. With one repository the name can be left out.
- **It only reads,** and can be turned off in the project's settings. [`git_act`](#acting-in-git) is what writes.
- **All of it is fenced** as information, titles and names included: anybody may have written it. When some of it is by an outsider, that is said beside their name, and reading it holds what the lead does next until the user [trusts it](#text-from-outside).
- **Each comment has its `id`,** which `git_act` answers, resolves or deletes it by.
- **Long ones are cut and say so:** the newest comments up to 40,000 characters, and the lines of a diff up to 60,000. The files left without lines are still listed, and `file` asks for one.
- A part of a pull request that can't be read, such as its checks, is a note in the answer. When the item itself can't be read, the host's own words come back, with where the user connects an account.

### Whose words count

The author check (`outsidersAmong`) asks the Git host about each account that wrote a part of what is read: may it write to this repository? One that may is an insider. So are the user's own account and the ones they always trust (`Crew.trustedAuthors`, by host and login, and by account id on Bitbucket, where names are not unique). Everybody else is an outsider, and so is an account the host doesn't answer for, and a part without an author.

- Answers are kept for 5 minutes, so a right that was taken away counts that much longer. An answer that did not come, or that names nobody, is not kept: the account counts as an outsider for that one time.
- When there are only insiders, the text is noted as trusted (`crew.readInside`), so a task for that issue is not held either.
- **`trustedAuthors` can only get shorter through `PATCH`.** An author is added by `POST /crews/:id/trust` with `{authors}`, for the app only, and only one who wrote a text that is open.
- What a task reads with its own shell, for example `gh issue view`, is not checked. A task the user made from an issue counts as one that works on text from outside, whoever wrote it.

## Acting in Git

`git_act` does one thing on GitHub, GitLab or Bitbucket: comment, reply, review, resolve a thread, ask for a review, edit, open an issue or a pull request, push, merge, close, release, delete. The lead has it, and so has the agent of each task of the project. The core does it with the account the user connected, so no agent holds a token.

**The permissions** (`Crew.git`, the Git group in Settings) have one level for each kind:

| Permission | What | A new project |
|---|---|---|
| `read` | `git_read` | `allowed` (or `off`) |
| `push` | `push`, `open_pull` | `allowed` |
| `comment` | `comment`, `reply`, `review`, `resolve_thread`, `request_review`, `edit_pull` | `public` |
| `issues` | `create_issue`, `edit_issue` | `public` |
| `merge` | `merge`, `close_pull` | `ask` |
| `remove` | `release`, `delete_branch`, `delete_comment` | `off` |

- `off` refuses, and the agent is told to say so. `ask` waits for the user. `public` waits only where everybody can read the repository (`isPublic`; a host that doesn't tell counts as public). `allowed` does it.
- **The command line can only make them stricter** (`opensGit`), and makes no new project with more than a new project has. An agent can run `agetor`, so there it would be no permission.
- **Text from outside comes first.** While the lead has read one, or for a task that works on one, everything waits, whatever the level (`gitHold`).
- **The switches hold this tool, not the shell.** The agent of a task has the user's shell, with their `git` and `gh`. What holds it there is a paragraph in its prompt (`gitRules` in `start.ts`), which follows the permissions as they were when the task was made. Settings says so.

**The call is completed before anybody decides** (`complete`): the repository as its host calls it, the branch, the base, the title and address of the issue or pull request, and for a merge its newest commit. What waits is a row of `crew_actions` of the kind `git` with the whole call (`CrewAction.git`), so what the card shows is what is done.

- **The card** (`GitAction` in `LeadHolds.tsx`) shows who asks, the text word for word, each comment on a line, and why it waits. The user can edit the text first. "And don't ask again" sets that permission to `allowed` and does the others of its kind that waited for it; it is not offered while a text from outside is the reason.
- With the orchestrator off, the cards of the tasks stand above the board (`TaskHolds`).
- `POST /crews/:id/actions/:actionId` takes `{allow, text, always}`, in the app. A paired phone sends `{allow}` alone, and its yes is signed over the text on the card; editing it or always allowing stays in the app ([remote-gateway.md](remote-gateway.md#projects)). When the host doesn't do it, the card stays with the reason and the text as the user left it, and they can say yes again or no.
- **A merge is of the commits the user saw.** With newer ones on the branch, or when it goes into another branch by now, it is refused, the card goes, and the lead is told to ask again. GitHub and GitLab are told the commit as well, so one that arrives in the same second isn't merged either.
- The same call twice makes one card. What waited is done by itself when nothing holds it any more (`releaseGit`): the text was trusted, or the permission is `allowed` now. What the lead asked for waits longer while it rests.
- **It is written into the chat** of who did it, and into the lead's, as the status line `crew-git: {did, url, by}` (`GitNoticeLine`), with a link.
- An answer waits 45 seconds. What takes longer goes on, and the lead is told how it ended, as it is of every card.

**A task** gets `git_read` and `git_act` when its harness takes an MCP server from Agetor: Claude Code, Codex, GitHub Copilot, fx, Antigravity, Cursor, Rovo CLI and [OpenCode](harness-opencode.md) (`taskServerOf`, used by the launch and by the route). Gemini goes without: it reads servers only from its own settings files, those of the user or of the repository, and one Agetor names for a launch (`GEMINI_CLI_SYSTEM_SETTINGS_PATH`) counts only when root owns it. The lead can do it for such a task. The route is the one of a pipeline step, `/mcp/pipeline/:stepTaskId`, with that task's token ([security.md](security.md)). In [Earlier tasks](crews.md#earlier-tasks) only a task that the orchestrator made gets them: one from 1.x, or one that names no project, starts its agent as 1.x did. The server is called `project_tools`, or `pipeline` for a step that also delegates. It also holds [`message_orchestrator`](#messages-from-tasks) and the tools for the [browser](browser.md#agents), which every task has.

- `push` and `open_pull` are for the branch of its own checkout only, named or not. The lead names a task. The main branch and the one a task started from are refused.
- `open_pull` pushes, opens the pull request against the branch the task started from, and records it on the task (`recordTaskPr`). A branch that has one is only pushed. Changes that are not committed are mentioned.
- A step of a pipeline acts as its pipeline's task.
- When the project tools can't be registered, the task runs without them, and its chat says so once in a session.

**Not everywhere:** resolving a thread, asking for a review, releases and deleting a comment work only on GitHub. GitLab has no verdict that asks for changes, so there it is refused before anything is posted. On Bitbucket a pull request has only a title and a text to edit. Elsewhere a review with comments on lines is posted as single comments, then the verdict.

## Following

Every task of a project follows its pull requests, all of them, and the issue it came from. When something happens there the task gets it in the session it has, also when it had finished. The core asks the Git hosts (`crew/follow.ts`), because they can't call this computer. No agent runs for that, so waiting costs nothing.

| What happens | The task | The lead |
|---|---|---|
| A comment or a review on the pull request | gets the text and the line it is about | hears later what the task did |
| A comment on the issue | gets the text | is told |
| A check fails, or there is a conflict with the base | gets the check's name, its log's address and the commit, and puts it right | is told when three tries in a row did not help |
| Somebody else pushes to the branch | is told with the next news, never woken for it | nothing |
| It is merged | when all its pull requests are, it moves to Done | is told, and starts what waited for it |
| It is closed without a merge | moves to Review. It is followed again when somebody opens it again, with what was said in between | is told, and asks the user |

**What a project does** (`Crew.follow`, under Pull requests in Settings): `act` is all of the above. `tell` wakes nobody: the user gets a notification and a line in the chat of the task and of the project. `off` doesn't look. With `git.read` off nobody looks either. One task can be left out with the switch in its Details (`tasks.crew_follow_off`, `PUT /tasks/:id/follow`). The command line can only turn it down (`followsMore`), and can't use that switch.

**What is followed** is made anew from the tasks before every round (`follow.sync`): `tasks.prs`, the `prs` of each repository, and `issueUrl`. So archiving or deleting a task, or moving it to another project, needs no call. A pull request that an agent opened with a `gh` of its own is found when the task rests, by asking the host for the open one of its branch (`findPulls`), and only when the branch is on the remote. On a branch that was there before the task, it counts only when the connected account opened it.

**How often.** A round every 15 seconds looks at what is due, four at once. A pull request is looked at every minute while its checks run, its task works, or something changed in the last half hour. After that every 3 minutes, from 6 hours on every 10, from three days on every 30. One that was closed without a merge is looked at for a week more. All looks at one host share a third of what it allows in an hour (`HOURLY`), so with many pull requests open they are further apart. A host that doesn't answer is asked again after 2, 4, 8, … minutes, at most 30, and the task's Details say so.

**Once each.** What is found is saved first, one row of `crew_heard` for each key (`comment:<id>`, `check:<commit>:<name>`, `conflict:<commit>`, `merged:<address>:<when>`, …), so a restart or a second look tells nothing twice. What happened before the task followed is not told. For a pull request it opened within the last hour, that is before it was opened.

**When the task gets it** (`deliver`): at once when it rests, or right after its turn. Not while it is in line, waits for an answer, was stopped by the user, or has never run. Going to work counts as a start of the project, so [the limits, the free places](#what-holds-a-task) and [Stop all](#stop-all) hold it too. What waits is looked at again before it goes out: a check that is right by now, and an old commit, are left out. A check that runs again waits for its result, and when the checks can't be read, what was known of them counts. The three tries begin again when the last commit is right: all its checks are done and none failed, or it has had none for ten minutes. One message holds up to 20 things, and for a step of a pipeline as many as fit; a single comment that is too long for it is cut. It is a `<project_news>` message like the lead's, and the batch is settled the same way (`fateOf`). A pipeline goes on at the last step an agent did (`sendBackPipeline`), once it is done.

**It doesn't answer itself.** Agents write under the user's account, so a name can't tell the user's comment from an agent's. What `git_act` posts is remembered before it goes out (`crew_posted`, a digest of the text). A comment by the connected account is also left out when its text stands in what the task did in the ten minutes before, as with `gh pr comment` (`isEcho`). Everything else under that account is the user, and the task gets it.

**Strangers wait for the user.** A comment by somebody who [can't write to the repository](#whose-words-count) is `held`. All of a task's stand on one card (`CrewAction` of the kind `comment`; `Comments` in `LeadHolds.tsx`, above the board when the orchestrator is off), with Pass it on, Leave it out and Always trust. No limit that is lifted lets one through (`release` skips them).

**A task and a bot don't answer each other forever.** `Crew.maxRounds` (5 in a new project, null for no limit, only from the app) is how often in a row a task goes to work on comments that only bots wrote. `tasks.crew_bot_rounds` counts it. After that the next ones wait on the same card, with the reason `rounds`. A comment by a person, a message of the user to the task in the app or on the phone, and a yes on the card begin the count again. Failing checks and conflicts don't count here, because they have a limit of their own. A bot is known by its name (`isBotName`), which guesses wide: a person taken for one is only asked about more often.

**The lead** is told through its [news](#news), kind `follow`.

## Its life

- **Nobody starts, archives, unarchives, moves or deletes it by itself.** Those routes answer `409 {code: "crew-lead"}`, and `PATCH /tasks/:id` takes only `model`, `effort`, `speed` and `maxMode`.
- **Archiving the project** stops and archives it. Unarchiving brings it back with its chat.
- **Turning it off** (`leadOff`, the Orchestrator switch in Setup) does the same to it while the project goes on, with a [board](crews.md#the-board) in the place of the chat. Its cards go off the screen, it is told no news, and a message to it is refused with `409 {code: "lead-off"}`. `leadRests(crew)` is the one test for both. Turning it on again brings back the chat, its cards and its notes, and it is told what happened meanwhile. One whose turn was cut short is told after the user writes, as after Stop.
- **Deleting the project** deletes it first, with its chat, its session's token files and its folder. The project's tasks stay. All of it runs under the lead's lock (`deleteCrew`), so a message or news that comes meanwhile finds no project, and makes no other orchestrator.

## How to test it

`crew-lead.test.ts` runs on the fake Claude driver. `__agetor_fake_claude_tool__[<tool>:<json>]` in a message makes the fake call that tool on the server its launch registered, and answer with what came back. `crew-work.test.ts` is about tasks, questions and news; `__resetCrewNewsForTest({togetherMs})` shortens the wait and forgets what the process knew, as a restart does. `__setSessionCharsForTest` makes a session full early. The fake never confirms a message, so its queue rows stay `sending`. `crew-lead.it.test.ts` runs the real launcher, a real host and the Claude stub, and checks the arguments Claude is started with. `crew-lead-acp.it.test.ts` does the same on the stubs of Cursor, Antigravity, fx and Rovo CLI, and `crew-lead-launch.test.ts` is about the settings files and the answers to permission requests. `__agetor_fake_claude_reply__` makes the fake answer with the text behind it, which is how a block is written in a test. `crew-steps.test.ts` is about the steps it puts together. `crew-git-read.test.ts` and `crew-git-act.test.ts` answer for the Git host with `mockGitHubFetch`; the second pushes to a bare repository next door (`pushInsteadOf`). `crew-follow.test.ts` does so for the looks, which it makes by hand (`lookNow`, after setting `next_at` to 0). `e2e/project-chat.spec.ts` uses the chat in the app, `e2e/project-run.spec.ts` the limits, Trust it and Stop all, `e2e/project-manage.spec.ts` the cards above it, `e2e/project-asks.spec.ts` what tasks ask there, `e2e/project-ask-in-place.spec.ts` answering while messages come, `e2e/project-steps.spec.ts` steps of its own and Save as pipeline, and `e2e/project-git.spec.ts` the cards and settings for Git, on a stub of GitHub.
