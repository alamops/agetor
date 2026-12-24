# The orchestrator of a project (the "lead" in code)

Every v2 project ([crews.md](crews.md)) has one agent the user talks to about all of its work. On screen it is the project's **orchestrator**. In code it is the project's **lead**, because `orchestrator.ts` is the core's run engine. The plan is [crew-stage-3-build.md](../plans/crew-stage-3-build.md).

**What exists so far:** its session, its brief, three tools that read, and the route that takes a message. It starts no tasks yet, and the project screen has no chat yet.

| File | What it holds |
|---|---|
| `src/shared/crew-lead.ts` | the tools' names and descriptions, the kinds that can lead, the brief's tag |
| `src/bun/crew/lead.ts` | `messageLead`, `followCrewChange`, `deleteLead` |
| `src/bun/crew/lead-brief.ts` | `composeBrief`, `describeSetup`, the MCP instructions |
| `src/bun/crew/lead-tools.ts` | the tools behind `/mcp/project/:leadTaskId` |
| `src/bun/agent-mcp.ts` | the JSON-RPC half, shared with a pipeline step's tools |
| `src/bun/pipeline-mcp.ts`, `pipeline-mcp-registration.ts` | its token, and how a launch registers its server |
| `src/bun/migrations/111_crew_lead.sql` | `tasks.crew_lead_of`, with one lead per project |

## It is a hidden task

The lead is a row of `tasks` with `crewLeadOf` set to its project. So it has everything a task has: runs, saved events, question cards, a queue for messages, an agent host that outlives the app. What is different:

- `crewId` is null. It takes no place in the project's queue, isn't counted as running, and is left out of the project's task list, `agetor ls`, the TUI and the Git dialog's "existing task" list. A question it asks does mark its project as waiting for the person.
- It works in `<dataDir>/crews/<projectId>/`, an empty folder, with isolation `none` and the mode `ask`.
- Its title is the project's name and follows it.
- `Task.crewLeadOf` is written only at insert, through `createTask`'s internal `leadOf`. No route reaches it.

## Messages

`POST /crews/:id/messages` takes `{text, agent?, model?, effort?, typed?}` and answers `{taskId, runId, pending?}`.

- **The first message makes the lead.** `agent`, `model` and `effort` choose who leads; without them it is Claude Code, else the first harness that is on and can lead. They are read until it has run. After that another harness answers 409, and its model and effort are changed with `PATCH /tasks/:id`, as for any task.
- **One message at a time for each project** (`oneAtATime`), so two first messages can't make two leads. The unique index is the last word.
- **A message continues the session** when the lead has one on its harness, or has a live run. Otherwise it starts one (`startTask`), with the brief in front. So a first run that never got a session doesn't leave a chat without its brief.
- `POST /runs/:id/input` on one of its runs goes the same way.
- An archived project takes no messages.

## The brief

The first message of a session is sent as `<project_brief>…</project_brief>`, a blank line, and the user's own text. The brief says what the agent is for, what it may do, how its tools are called, and what the project has (`describeSetup`). It is the one text Agetor adds here, it names no product, and a message that carries it is not marked as typed by the person ([pasted-content.md](pasted-content.md)). Saved and shown, the message is the text as sent, so what the agent was told can always be read.

The project can change after the brief went out, and a session can lose its first message to `/clear` or a compaction. `list_setup` answers with the project as it is now, and the MCP server's own instructions, which a client reads each time it connects, say to call it then.

## What it may do

It reads. Nothing in its session can change a file or reach the network with a tool of its own:

| Harness | Limit |
|---|---|
| Claude Code | `tools` is `Read, Grep, Glob, AskUserQuestion` (`CREW_LEAD_CLAUDE_TOOLS`), and `--strict-mcp-config` leaves only Agetor's own server. `--tools` and `--allowedTools` in `AGETOR_CLAUDE_ARGS` are dropped for it |
| Codex | `--sandbox read-only`, whatever the row's mode says. Codex reads files through its shell, so it keeps the shell, and the sandbox refuses writes and the network. MCP servers in the user's own Codex config still load, with whatever they can do |

The other kinds can't lead yet (`CREW_LEAD_KINDS`): they need a way to take the tools, or a check on every call.

The project's folders are passed as extra directories to Claude, and Codex's sandbox reads everywhere. When the folders change, an idle Claude session is ended, and the next message resumes the conversation with the new ones. A session at work keeps the old ones, and asks before it reads elsewhere.

**Trust.** Claude is only started where the user trusts the folder ([agent-host.md](agent-host.md)). For a lead the question is about the project's folders. Its own folder is empty and made by Agetor, so it is stored as trusted when it is made.

## The tools

The server is `project_tools`, on `POST /mcp/project/:leadTaskId`. The route's policy is `callers: "lead"`: only the token of that very lead opens it ([security.md](security.md)). What a call acts on is the project that task leads, never a value from the request, and the project is read again for every call.

| Tool | Answers |
|---|---|
| `list_setup` | the project's instructions, folders, skills, pipelines and Agents, and what each is for: the text written for this project, else the pipeline's or Agent's own |
| `list_tasks` | id, title, status, what it waits for, who does it, branches and pull requests. By `status` and `search`, 50 at a time, archived ones only when asked |
| `read_task` | one task: what it was asked, what it asks the user, its pipeline's steps with their handoffs, its last answer, the files it changed |

- A task of another project, or of none, is "no task with that id".
- **What an agent wrote is fenced.** In `read_task` the prompt, answers, handoffs, questions and paths stand between two markers with a random token, as a helper's results do ([pipelines.md](pipelines.md)). Only the title, the state, the branch and the pull requests stand outside, cut to one line.
- A lead whose tools can't be registered is not started: the run fails with the reason. It could only guess about the work.

## Its life

- **Nobody starts, archives, unarchives, moves or deletes it by itself.** Those routes answer `409 {code: "crew-lead"}`, and `PATCH /tasks/:id` takes only `model`, `effort`, `speed` and `maxMode`.
- **Archiving the project** stops and archives it. Unarchiving brings it back with its chat.
- **Deleting the project** deletes it first, with its chat, its session's token files and its folder. The project's tasks stay.

## How to test it

`crew-lead.test.ts` runs on the fake Claude driver. `__agetor_fake_claude_tool__[<tool>:<json>]` in a message makes the fake call that tool on the server its launch registered, and answer with what came back. `crew-lead.it.test.ts` runs the real launcher, a real host and the Claude stub, and checks the arguments Claude is started with.
