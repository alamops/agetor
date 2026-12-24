# Agetor v2, stage 1: findings

What the experiments of stage 1 ("Names and spikes") showed, on 23 December 2026. The scripts are in [`crew-spike/`](crew-spike/README.md). They run the real command-line apps, and most of them Agetor's real core and agent hosts, with a stand-in for the model that reports what it was shown.

**Still open:** the last check of Claude's pushes, and Antigravity, Cursor, Rovo CLI and fx. They need a signed-in account, so the owner tests them by hand later. Stage 2 doesn't depend on them, stage 3 does.

## 1. Pipelines: send a finished one back, and run one that was never saved

Both work, and the code is in this branch, with tests (`src/bun/pipeline-send-back.test.ts`). Nothing in the app calls it yet.

- **Send back** (`sendBackPipeline`): a finished run goes on from a chosen step with a message, keeps its history and passes the last handoff on. It works several times in a row.
- Two rules had to change. A later step that waits for several branches takes the last result of the branches that did not run again. Each round gets the whole step limit, or a long pipeline could not be sent back.
- The step's agent is a new one. It reads the message, the handoff and the files, not the old agent's session.
- The step is told who wrote the message. When it was the orchestrator, the text says that it is another agent, not the user.
- **Never saved** (`customPipeline` of `createTask`): the steps are frozen on the task, so retry and restart work as for a saved pipeline. A step that nothing leads to is refused, because it would silently never run.

## 2. One session takes events and messages in turn

It works. One Claude Code session took 900 project events and 300 messages while the core was killed 15 times. Nothing was lost, nothing came twice, and everything arrived in order. No event was marked as the person's own words.

Rules for the inbox:

- **An event counts as sent only when the agent has read it** (its `queued_inputs` row is `delivered`). The first version counted it when the send was accepted, and lost events when an agent failed to start.
- One batch of events at a time, only when the orchestrator is idle, through `sendInput(..., { verbatim: true })`.
- `queued_inputs` keeps the last 20 delivered rows of a task, so the inbox needs its own table for "was this delivered?".

Not tested: renewing the session when the model's window is nearly full. The run stayed below that point.

## 3. The chat moves to another harness and carries on

It works. A chat of 200 messages went from Claude Code to Codex, Copilot, OpenCode and back to Claude Code. Each saw every message, right after the move and on the next message. Gemini needs one change first, below.

- **A bug in 1.3.1, fixed here.** After a switch, the first message went out as if the task were still on the old agent. The new agent's session was saved in the wrong place and the next message started from nothing. OpenCode did not start at all. It affects any task whose agent is changed between messages (`sendInput`; test in `src/bun/orchestrator-send-after-switch.test.ts`).
- **Returning to a harness sends only what was said since.** It still has its old session, and sending everything again doubled the chat (846,000 characters instead of 427,000).
- **The handover must fit the model's window with room to spare.** At 320 KB Copilot kept everything. At 417 KB it took the handover, then shortened its own history on the next message. So the oldest part must be summarised by Agetor before that point.
- **Gemini should take its prompt on standard input.** Agetor passes it as an argument and limits it to 4 KB. A file does not replace it, because Gemini reads only the start of a long file unless its model asks for the rest. On standard input it took 417 KB and still had all of it after a resume.

## 4. Agetor's tools, after a resume, with the shell off

All five harnesses that run here can do it. "No shell" means that the model is not offered one.

| Harness | Tool on the first turn | After a resume | Shell and edits off | What it needs |
|---|---|---|---|---|
| Claude Code 2.1.357 | Yes | Yes | Yes, only Read, Grep and Glob are left | `tools`, `mcpServers` and `allowedTools` in the SDK options |
| Codex 0.180 | Yes | Yes | Shell off. `apply_patch` is still offered, and the read-only sandbox refuses it | `features.shell_tool=false`, `features.unified_exec=false`, `sandbox_mode="read-only"`. The model finds the tool through Codex's own tool search |
| Copilot 1.0.129 | Yes | Yes | Yes | `--available-tools` with an exact list |
| Gemini 0.74.1 | Yes | Yes | Yes | A settings file. The check used `GEMINI_CLI_SYSTEM_SETTINGS_PATH`, and passed because it ran as root: **Gemini skips a system file that root doesn't own, and with it the shell lock.** Stage 3 found this and uses `.gemini/settings.json` in the orchestrator's own folder with `GEMINI_CLI_TRUST_WORKSPACE=true`, which was checked as an ordinary user |
| OpenCode 1.19.6 | Yes | Yes | Yes | `OPENCODE_CONFIG_CONTENT` with `"*": "deny"` and the allowed tools |
| OpenCode 2 beta | Yes | Yes, in a running server | Yes, `execute` must be denied too | **The server forgets the tool when it restarts**, so Agetor registers it before each turn |
| fx | Open | Open | Open | Its hosts are blocked here. It took a tool in an earlier spike |
| Cursor | Open | Open | Open | Agetor sends it no tools today. An earlier spike was stopped by the account's plan |
| Antigravity | Open | Open | Open | Agetor sends it no tools today |
| Rovo CLI | Open | Open | Open | Agetor sends it no tools today |

Shell off is a guard rail, not a sandbox. A harness still runs with the user's rights.

## 5. Claude pushes when the orchestrator wrote the instructions

Not settled. Claude's auto mode asks a safety check on Anthropic's servers, which a stand-in cannot replace. Its documentation says that a push to any branch of the working repository is allowed, and that a force push and merging an unapproved pull request are not.

What is proven: a permission rule for one exact command runs without that check.

- `Bash(git push origin <the task's branch>)` and the same with `-u` worked. `main`, other branches and chained commands were not let through.
- **Never use a wildcard.** `Bash(git push origin agetor/*)` also let `git push origin agetor/x:main` push to `main`, and a deny rule did not stop it.

Plan: Agetor gives each task those two exact rules, or pushes through its own Git tool. One prompt on a signed-in Claude confirms it.

## 6. Names

The saved folders are now called "Repos and folders" in the app, so "Project" is free for v2. Only visible text changed. The command `agetor projects`, the routes and the database keep their names until the v2 command line is built.

## What this changes in the plan

- No open question about the pipeline runner.
- Gemini's prompt moves to standard input before Gemini can be an orchestrator.
- The handover has two forms: the whole chat for a new harness, and only the news for one that was there before.
- Whether 2.0 waits for a harness is a question only if one of the four open rows fails.
