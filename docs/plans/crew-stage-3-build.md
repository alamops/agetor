# Stage 3 of v2: the orchestrator and its chat

How stage 3 of [Agetor v2](crew-stage-2-build.md) is built. The contract of what exists is [crew-lead.md](../architecture/crew-lead.md); this file is the order of work and the decisions behind it.

## What the stage gives

The user opens a project, writes what they want in its chat, and the orchestrator answers, starts tasks for the work, chooses the pipeline or Agents for each, asks when something is the user's to decide, and comes back when a task needs attention or has finished.

## Decisions

| Question | Answer |
|---|---|
| What the orchestrator is | An ordinary Agetor agent, on the harness, model and effort the user picks, in a hidden task. Every harness can be one by the end of the stage |
| What it may do itself | Read. Work happens in tasks, each in its own worktree |
| How it acts | Tools on an MCP server Agetor runs. A harness that can't take one writes a marked block instead |
| Run or Propose | A new project starts in Run: a task the orchestrator starts, runs. With Propose it waits in Backlog until the user starts it. **This stage has Propose only**; Run and the setting come with stage 4 |
| Steps where a person decides | They are the user's, unless the project hands them over for that pipeline |
| How it hears about tasks | Agetor writes to it when something happened, and only while it is idle. Nothing polls |
| Changing its harness | The conversation goes along, as text the new one reads first |

## The pull requests

Each goes into `v2` and works by itself.

1. **The session and the tools it reads with.** The hidden task, its brief, `list_setup`, `list_tasks`, `read_task`, the token and route, the limits on Claude Code and Codex, and its life with the project.
2. **The chat.** The middle of the project screen is the orchestrator's conversation, with its harness, model and effort, and a composer that keeps its draft. The Tasks panel stays on the right. The command line gets the same chat.
3. **It prepares work.** `start_task`, which the user starts, on a pipeline or an Agent of the project; `ask_question` and `close_question`; events saved until they are delivered, and the messages that wake it.
4. **Git, notes and search.** Reading issues, pull requests, comments and checks through Agetor's Git connections; notes the project keeps; search in the project's chats.
5. **Its harness and its length.** Changing the harness with a handover, and a fresh session before a long chat fills the model's context. The oldest messages of a long chat are cut to their beginnings by the core instead of summarized by a model.
6. **Every harness.** The tools on Copilot, Gemini, OpenCode, Antigravity, Cursor, fx and Rovo CLI, and the marked block for a version that can't take them.

Stage 4 has the rest: Run, writing to, stopping and retrying tasks, deciding reviews that were handed over, steps composed for one task, Git actions, and following pull requests.

## What must hold throughout

- An orchestrator's rights never pass to text it read. What agents, issues and pull requests say is fenced and named as information.
- Starting the same work twice is refused: a start carries a key, and the same key answers with the task that exists.
- An event is delivered once, and a crash between the two loses none.
- No timer ends or limits an agent, a task or a chat.
- Agetor keeps the orchestrator from changing files on every harness. Where the user's own settings can still allow it (Rovo CLI), the chat says so.
