# Stage 4 of v2: the orchestrator works by itself, or not at all

How stage 4 of [Agetor v2](crew-stage-2-build.md) is built. The contracts of what exists are [crews.md](../architecture/crews.md) and [crew-lead.md](../architecture/crew-lead.md); this file is the order of work and the decisions behind it.

## What the stage gives

An issue number in the chat becomes an open pull request with green checks and a reply on the issue, and the user only answers reviews. Somebody who prefers the board of 1.x turns the orchestrator off and has it back.

## Decisions

| Question | Answer |
|---|---|
| Orchestrator or board | A switch for each project, on at the start. Settings says how new projects start |
| What off means | Its session ends, nobody can write to it and it is told nothing. Its chat, its questions and what it is owed are kept for when it is on again |
| Where the board is | In the middle of the project screen, in the place of the conversation. The Tasks panel would show the same tasks twice, so beside the board it opens only for New task |
| Earlier tasks | Has no orchestrator, so it always shows the board |
| Run or Propose | A new project starts in Run. Projects made before the setting existed stay in Propose, which is what they had |
| Text from outside | Run comes together with the rule for it: what the orchestrator starts after it read something from a Git host waits for the user. At first all such text counts, and the check of its author then narrows it |
| Limits | None at the start. Only the app sets one |
| What needs the user | Merging and closing a pull request, and anything public. Only the app can say yes |

## The pull requests

Each goes into `v2` and works by itself.

1. **The switch and the board.** `crews.lead_off`, the board with its drag, keyboard and scroll position from 1.x, the setting for new projects, the command line.
2. **Run.** Propose or Run for each project, the rule for text from outside, the limits on tasks started and on quota, the count of tasks started since the user last wrote, and Stop all.
3. **It manages tasks.** The limit on how often it tries a task again. Tools that write to a task, stop it, run a blocked step again and decide a review that was handed over, a finished pipeline that is entered again for a follow-up, and human steps in the chat.
4. **Pipelines of its own.** The limit on Agents in one task. Steps composed for one task, their card in the chat, and Save as pipeline.
5. **Git.** Actions with permissions for the orchestrator and its tasks, the check of an author, and the cards that ask before something is posted.
6. **Following.** A task hears about its pull requests and its issue until they are merged or closed, on GitHub, GitLab and Bitbucket.

## What must hold throughout

- What stage 3 promised ([crew-stage-3-build.md](crew-stage-3-build.md)).
- An OK for outside text or a public post, a Git permission and a limit are given only in the app. A command line that an agent can run never gives one.
- Turning something off never loses what was said, asked or owed.
