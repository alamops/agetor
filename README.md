<div align="center">

<img src="src/assets/agetor-icon.png" alt="Agetor" width="112" height="112" />

# Agetor

**The harness orchestrator.**<br />
Tell one orchestrator what you want. It splits the work into tasks, picks a pipeline or an Agent for each one, and runs them in parallel on the coding agents you already use. Every task gets its own git worktree, on your machine.

[![Latest release](https://img.shields.io/github/v/release/alamops/agetor?style=flat-square&label=release&color=4c1)](https://github.com/alamops/agetor/releases/latest)
[![Platform](https://img.shields.io/badge/macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-111?style=flat-square&label=platform)](#install)
[![License: MIT](https://img.shields.io/github/license/alamops/agetor?style=flat-square&color=blue)](./LICENSE)
[![Built with Bun](https://img.shields.io/badge/built%20with-Bun-fbf0df?style=flat-square&logo=bun&logoColor=000)](https://bun.sh)
[![Sponsor](https://img.shields.io/badge/sponsor-%E2%9D%A4-ea4aaa?style=flat-square&logo=githubsponsors&logoColor=white)](https://github.com/sponsors/alamops)

[Website](https://agetor.dev) · [Download](https://github.com/alamops/agetor/releases/latest) · [Quick start](#quick-start) · [Upgrading from 1.x](#upgrading-from-1x) · [Pipelines](#pipelines) · [CLI](#command-line-interface) · [Contributing](#contributing)

<br />

<img src="docs/agetor-demo.png" alt="A project in Agetor: its repositories, pipelines and Agents on the left, the conversation with its orchestrator in the middle, and its tasks on the right, sorted by what needs you" width="100%" />

</div>

---

## Why Agetor

Coding agents are good enough now that the limiting factor is you: one terminal, one conversation, one branch at a time. Running ten of them only moves the problem, because now you hand out the work, watch ten conversations and remember what waits for what.

In Agetor you talk to **one orchestrator per project**. You say what you want. It reads the code, splits the work into tasks, and gives each task to the pipeline or the Agent that fits, on whichever harness you set that up with. Every task is a real session of the agent's own CLI in its own git worktree, and you can open it, write to it and review it like any other. The orchestrator hears when a task finishes, fails or gets a review comment, tells you what matters, and starts what comes next.

**Agetor doesn't replace your agents, and it doesn't replace your harness.** Claude Code is still Claude Code, with the same login, skills, MCP servers, slash commands and settings. Agetor adds what one terminal can't give you: many agents working in parallel, isolation between them, and one place to ask, answer, review and ship.

- **Local-first.** Everything runs on your machine. There's no Agetor account, no cloud relay and no telemetry.
- **Non-invasive.** Agetor hands its own tools to an agent for one launch, and leaves your settings alone. It doesn't edit your `CLAUDE.md`, and it changes Claude's configuration only when you ask for it, in the extensions manager. It drives the real CLI the way you would.
- **Restart-safe.** Every agent runs in its own small background process (an *agent host*) with a log of everything it does, on macOS, Windows and Linux. Quitting, crashing or updating Agetor doesn't stop a turn in progress: the next launch reconnects, replays the log without duplicates, and brings back questions and permission requests that were waiting for you. A turn that finished while Agetor was closed is loaded and moves the task as usual. No `tmux` is needed. See [Agent hosts](docs/architecture/agent-host.md).

---

## Features

### Orchestrate

- **Projects.** A project is a selection of repositories and folders, skills, pipelines and Agents, with instructions of its own. For each pipeline and Agent you write **what it's for**, and that text is what the orchestrator chooses by.
- **An orchestrator for each project.** It reads your code and never changes it: the work happens in the tasks it starts, each with the reason why it exists. Any of the nine harnesses can lead, and you can change harness, model or effort in the middle of a conversation. What the project has to remember goes into its notes, which every task gets.
- **They talk to each other.** The orchestrator can write to the agent of a task, or of one step of a pipeline, while it works. That agent can write back: when the plan does not fit, when it found something other tasks have to know, or when you asked to hear how it goes. Gemini CLI can lead, but its tasks can't write to the orchestrator.
- **Custom pipelines on demand.** When several Agents are needed and no attached pipeline fits, the orchestrator puts steps together for that one task. **Save as pipeline** keeps the ones worth keeping.
- **As free as you want it.** A new project starts its tasks by itself, and nothing is limited. In the project's **Settings** you can have tasks wait for your OK, and limit the tasks at once, the starts between two messages from you and the Agents in one task, or keep a share of your quota free. **Stop all** ends everything in a project at once.
- **Tasks, sorted by what needs you.** The Tasks panel groups them as *Blocked, Review, Running, Ready, Backlog* and *Done*, and they move by themselves as their runs start, stall, fail or finish. **New task** makes one yourself.
- **Or a board.** Turn the orchestrator off in a project's **Setup**, and the project shows its tasks as a kanban board you run yourself.
- **A git worktree for every task.** Each task runs on its own branch (`agetor/<id>-<slug>`) under `~/.agetor/worktrees/`, so two agents can work on the same repo at once without colliding. The base commit is pinned when the task is created, so the task keeps the same starting point even after the source branch moves on.
- **Nine harnesses, many accounts.** Run Claude Code, Codex, Cursor, Gemini CLI, fx, Antigravity, GitHub Copilot, OpenCode and Rovo CLI side by side. Rovo CLI uses your current account. For CLIs that support a second account, add a harness with its own home directory (`$HOME`, or the CLI's own config-dir variable). For GitHub Copilot that is a separate `COPILOT_HOME`; whether it also keeps the login separate isn't verified yet, see the [GitHub Copilot notes](#github-copilot-notes).
- **Agents (reusable profiles).** Save a harness, model, effort, mode, speed, instructions and skills as a named **Agent**, attach it to your projects, or start a task from it in one click.
- **Pipelines.** Chain Agents into a reusable graph on a canvas, such as *Plan → Implement → Review*. Steps hand context to each other, branch, fan out and loop, all in a single task. See [Pipelines](#pipelines).
- **Model discovery.** Model and effort pickers start from a curated list, and every harness CLI that can report its own models is asked at runtime, so a new model shows up without an Agetor release: Claude Code reports its models and each one's effort levels (including levels Agetor has never heard of) and whether it has a Fast mode; Codex reports the models your account offers, their default effort and Fast tier; Cursor's flat model list is grouped into one row per model with its effort and Fast choices; Gemini CLI 0.67 or newer lists its models; and fx, Antigravity and OpenCode report what your account offers. The CLI's order comes first and the curated list stays behind it as the fallback for an older CLI, an offline start or a logged-out account. The last list is remembered across restarts. For OpenCode that includes each model's variants, which show up as its effort choices. For GitHub Copilot, they include the models the CLI reports over its ACP server (with the current model's effort levels), falling back to the list your installed CLI version knows about. If the CLI's own list (Codex, Copilot) lacks the model you picked, or a model needs a newer CLI than you have installed, Agetor refuses the run with an upgrade hint instead of letting the CLI fail with a confusing error.

### Converse

- **A live, structured transcript.** Assistant text, thinking, tool calls, subagents, plans, TODO progress and files the agent sends you each render as their own UI components, not as raw terminal output.
- **Questions and approvals as cards.** Claude's `AskUserQuestion`, plan approvals and permission prompts show up as cards you answer in the panel. Pick an option, add a note beside it (Claude receives the note beside the option, and OpenCode, Antigravity and Cursor send them together, like `Red. Notes: use a darker shade`), or click the picked option again to unselect it. Agetor sends your answer back to the agent and the same turn carries on. fx and Rovo CLI permission requests, Antigravity permission requests and questions, and Cursor and GitHub Copilot plans work the same way.
- **Follow-ups at any time.** You can message a running agent and the message folds into its current turn. Drafts you're not ready to send go to a per-task **Save for later** tray.
- **An autocompleting composer.** `/` completes slash commands and skills, and the Extensions picker mentions an MCP server or a plugin. `@` completes files and folders, which Agetor resolves to real paths inside the task's worktree. You can also attach files and images and reuse saved prompts.
- **Claude's MCP servers, plugins and skills, without a terminal.** **Manage extensions** on a Claude task or account adds, edits, signs in to and switches MCP servers and claude.ai connectors, and manages plugins, skills, permission rules, hooks and the account's sign-in. `/mcp`, `/plugin` and the like open it from the message box. An MCP server that a repository brings starts only after you approved it. See [Claude extensions](docs/architecture/claude-extensions.md).
- **Built-in terminals.** Every task has terminal tabs rooted in its worktree. They are ordinary shells in the app, separate from the agents, and they end when you quit.
- **Reply to selected text.** Select part of an agent's answer to write or dictate a reply about it. Send it at once, or collect several replies and send them with your next message.
- **Voice dictation.** Speak into any prompt, comment or search box and Agetor types what you said, on your Mac, in about 99 languages. See [Dictation](#dictation).

### Ship

- **Diff review.** Review a branch's changes in the app. Select lines and send them back to the agent as a quoted follow-up.
- **Git host integration.** Works with GitHub, GitLab and Bitbucket Cloud. Agents can push their branch, open pull requests, comment and review with the account you connected, as far as the project allows. You can commit and push, open pull requests, check mergeability, create a conflict-resolution task, browse issues, and start a task from an issue's full comment thread.
- **Tasks follow their pull requests.** A review comment, a failing check or a conflict goes to the agent that wrote the code, in the session it has, also after the task has finished. When the pull request is merged, the task moves to *Done* and the orchestrator starts what waited for it. What a stranger writes waits for your OK first.
- **Import sessions started elsewhere.** Bring a Claude Code or OpenCode session you started in your own terminal into a project as a task in **Review**, with its history, then send a message to continue it. See [OpenCode notes](#opencode-notes) for what's specific to OpenCode.
- **Clone any repository.** Clone from any of those three hosts with live progress and cancel. Optionally, an agent then writes an `ELI5.md` tour of the codebase.

### Look at the result

- **A browser beside the conversation.** Open the app you're building next to the task that builds it. Click any part of a page and write what should change: the agent gets your words with a picture and the element they're about. Profiles keep accounts apart, per tab or per project, and there are incognito tabs. It uses the Chrome or Edge you have, or offers to download one.
- **Agents use it too.** They open pages, click through them, and attach pictures and videos of what they did. They start signed out, and get one of your profiles only when you allow it.
- **iOS simulators and Android emulators.** They open in the same panel, with the same comments, and agents can tap through your app on them. iOS needs a Mac with Xcode, and Android needs an Android SDK. Agetor installs neither.
- **End-to-end tests.** The **Tests** tab runs a project's tests written with the [e2e](https://www.npmjs.com/package/e2e) framework while you watch, in a browser or on a phone, and keeps a video of each test.

### Stay in the loop

- **Notifications.** A notification takes you to the task or the project that needs you, and an unread dot shows where an agent has said something new.
- **Usage meter.** Plan quota for Claude Code and Codex accounts, read through the Agent SDK and `codex app-server` (each agent's own CLI, never a login token), and for Antigravity accounts through `agy usage` when you ask, plus local token rollups, shown in the app bar's Harnesses panel, grouped by stack.
- **Themes and automatic updates.** Auto, dark or light theme. The app is signed, notarized and updates itself in place.

---

## Supported harnesses

A **harness** is the agent CLI Agetor drives. Agetor launches the real binary on your `PATH` with your existing login, and it doesn't proxy or re-implement the agent.

| Harness | Binary | How Agetor drives it | As the orchestrator, which only reads | Default model | Install |
| --- | --- | --- | --- | --- | --- |
| **Claude Code** | `claude` | The Claude Agent SDK driving your installed `claude` in an agent host, one per task (it uses your own login and subscription); output comes from Claude's own JSONL transcript | Has only tools that read, and Agetor's own | Opus 5.5 | `npm i -g @anthropic-ai/claude-code` |
| **Codex** | `codex` | `codex exec --json` for each turn in an agent host; the conversation resumes by thread id | Runs in Codex's read-only sandbox. MCP servers of your own Codex config still load | GPT-6.1 Sol | `npm i -g @openai/codex` |
| **Cursor** | `cursor-agent` | `cursor-agent acp`: [Agent Client Protocol](https://agentclientprotocol.com) (JSON-RPC over stdio) in an agent host; the conversation resumes by session id | Asks before each tool, and Agetor answers. Its settings refuse commands and writing | Grok 4.7 | `curl https://cursor.com/install -fsS \| bash` |
| **Gemini CLI** | `gemini` | `stream-json` headless mode for each turn in an agent host; the conversation resumes by session id | Has only tools that read, and Agetor's own | Gemini 3.1 Pro (preview) | `npm i -g @google/gemini-cli` |
| **fx** (Vercel Labs) <sup>experimental</sup> | `fx` | [Agent Client Protocol](https://agentclientprotocol.com) (JSON-RPC over stdio), through Vercel AI Gateway | Asks before each tool, and Agetor answers | DeepSeek V4 Flash | `curl -fsSL https://fx.sh/setup.sh \| bash` |
| **Antigravity** | `agy` | `agy acp`, the Agent Client Protocol over stdio, one child per turn; permission requests and questions are cards you answer; the conversation resumes by session id | Asks before each tool, and Agetor answers | Gemini 4 Neon (High) | `brew install --cask antigravity-cli` |
| **GitHub Copilot** <sup>experimental</sup> | `copilot` | `--output-format json` headless mode for each turn in an agent host, prompt on stdin; the conversation resumes by session id | Has only tools that read, and Agetor's own | Auto | `brew install --cask copilot-cli` |
| **OpenCode** | `opencode` | OpenCode 2 runs on a server Agetor starts and manages for each harness; OpenCode 1.x runs `opencode run` for each turn in an agent host. The conversation resumes by session id | An agent of its own that may only read | OpenCode's own configured model | `brew install opencode` (the `opencode-ai` npm package, OpenCode 1.x, also works) |
| **Rovo CLI** <sup>experimental</sup> | `rovo` | `rovo acp` in an agent host for each turn, with [permission cards and session loading](#rovo-cli-notes) | Asks before each tool, and Agetor answers. What your own Rovo settings allow is not asked | Rovo CLI’s configured model | [Install the standalone CLI](https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta) and run `rovo login` |

Claude Code and GitHub Copilot are enabled out of the box. Codex, Cursor, Gemini CLI, fx, Antigravity, OpenCode and Rovo CLI turn on by themselves, once, the first time Agetor finds their CLI installed, and a toast tells you which ones it turned on. If you turn one off in **Settings → Harnesses**, it stays off, even though the CLI is still installed. Extra-account harnesses you add are never touched. Settings and the onboarding checklist show whether each CLI is installed and, when available, its sign-in status, and give an install hint if it isn't.

### Harness stacks (backup accounts)

You can stack two or more accounts of the **same** harness — for example two Claude Code accounts — into one ordered train in **Settings → Stacks** (first is the primary, the rest are backups). When the account a task is running on hits its usage limit or is rate-limited, the task continues on the next account **with the same conversation, tools, MCP servers, skills, commands, plugins and settings**. A divider appears between the task's messages ("Switched to … — usage limit reached. Continuing from the transferred conversation.") and the run keeps going; the task never leaves *Running*. After the last account the train wraps to the first and pauses for one lap; when every account is out of quota the task blocks with a countdown and retries at the earliest reset (at most three times). Run manually to force a cooling account or reset the cap.

Each account keeps its **own login**: harness credential files are never copied. The primary's user-level config, MCP servers, skills and plugins are mirrored onto the backups, but never a login: provider keys, provider selectors and Codex login settings stay each account's own (the *Safe* mirror mode also skips settings hooks, permissions, status line and helper commands). The installed plugin payload is mirrored too; a marketplace's `.git` metadata is never copied because it can carry an access token. A message typed while an automatic swap is happening is held and sent on the new account in order; a manual account switch (picking another account of the stack in the task's account picker, or `PATCH /tasks/:id`) declines messages for the moment it copies the conversation, so nothing is pasted into the old account. Stacks are machine-local, are not exported in bundles, and the feature is inert without one; deleting the stack stops failover. The CLI mirrors the UI: `agetor harness stack ls|create|show|edit|rm`.

Codex accounts are isolated by `CODEX_HOME`; the newer stack behaviour copies the Codex rollout so `exec resume` continues the thread (a `thread_history` DB already in the destination is migrated best-effort). Codex MCP sign-in may need repeating on the backup.

Each harness offers the permission modes its CLI actually supports. They range from hands-off modes (*Auto*, *Full access*) to *Ask*, *Plan only* and *Read-only*.

Where the model offers one, pickers also show a **Speed** control: *Off*, *Fast* or *Ultrafast*. Cursor's Fast comes from its fast model variants, fx's Fast and Ultrafast come from the AI Gateway lanes your account's catalog lists for that model, and Claude Code's and Codex's Fast appear for models whose own CLI says they have one (Codex shows its own cost text; a change applies on the next run). Ultrafast costs more per token than Fast. On the CLI, use `--speed off|fast|ultrafast` (`--fast` and `--no-fast` still work).

### Codex notes

- **GPT-5.5 retired.** Codex no longer serves GPT-5.5 on ChatGPT plans. Tasks and Agents on it move to GPT-6.1 Sol when you upgrade; an effort GPT-6.1 Sol doesn't offer, like *No thinking*, becomes *High*.

### Antigravity notes

Agetor runs your own, unmodified `agy` through `agy acp`, the Agent Client Protocol. Google's [Antigravity terms](https://antigravity.google/terms/) permit running the unmodified harness through its supported interfaces, such as a third-party UI over ACP or another harness calling it as a tool or subagent. They don't permit using its credentials in other software, repurposing it as a raw model proxy, or sharing, pooling or reselling one person's entitlement among several users. Agetor never calls Google's endpoints or reads the Antigravity token, and Antigravity accounts can't be put in a harness stack.

- **Everywhere a task runs.** The app, the `agetor` CLI and terminal UI, and pipeline steps can all start and continue Antigravity turns. A script or another agent can run `agetor add --agent antigravity --title "…" --prompt "…" --start`, then `agetor send <id> <message>`.
- **Sign-in.** For a Google account, run `agy acp --login` once in a terminal. For a Gemini API key or Gemini Enterprise, add an Antigravity harness with its own account home and set the sign-in in **Settings → Harnesses → Edit**. Only the app can write the key.
- **Modes.** Every account is offered *Auto (sandboxed)*, *Accept edits*, *Ask everything*, *Plan only* and *Full access*. A task with no mode set runs in *Auto* on a Google account and *Full access* on an API key or Enterprise. Whatever `agy` asks permission for is a card you answer; *Full access* skips permissions.
- **Models.** Pickers list what `agy models` reports, including third-party models when it offers them. If your account doesn't offer a task's model (a free plan may not include the default), the run stops and lists the models it does offer.
- **During a turn.** A message you send while Antigravity is working goes into the running turn; if `agy` doesn't take it, it runs as the next turn. Its questions show as cards, which `agetor answer` handles too, and the run panel shows how full the context is. Its subagents appear as tabs showing what each was asked to do, not their work, which `agy` doesn't report.
- **Usage.** Quota is read only with `agy usage --json` (`agy` 1.5.22 or newer), and only when you press Refresh, open the Harnesses panel or a turn ends.
- **Turned on for you.** Antigravity turns on once when `agy` is found. If you had it off before this release, it may be turned on that one time; turn it off again and it stays off.

More detail: [docs/architecture/harness-antigravity.md](docs/architecture/harness-antigravity.md).

### Cursor notes

- **Three modes.** *Auto (force)* runs hands-off. *Plan* switches the session to Cursor's plan mode, which plans without editing; the New task dialog's Code/Plan toggle picks it for Plan. *Read-only* switches it to ask mode, for questions and answers with no edits.
- **Approving a plan.** When you approve a Plan task's plan card, Agetor switches the task to *Auto (force)* so Cursor can implement it. A task launched from an Agent keeps Plan, because the Agent defines its mode; detach the Agent or change the mode to implement.
- **No `--trust` flag.** `cursor-agent acp` doesn't read `--trust` or `--sandbox`, so Agetor passes neither; *Auto* passes only `--force`.

### OpenCode notes

- **Two CLI lines.** Agetor supports both OpenCode 2 (Homebrew's `opencode`) and OpenCode 1.x (the `opencode-ai` npm package), and picks the right flags from `opencode --version`. Settings → Harnesses and the onboarding checklist note when no OpenCode credentials are found (`opencode auth login`) and, on 1.x, that OpenCode 2 is available. OpenCode 1.x and 2 can't share one OpenCode data directory: once OpenCode 2 has run in a home, OpenCode 1.x commands in that same home fail, and Agetor then tells you to give the 1.x harness its own Home in Settings → Harnesses.
- **Default model.** The first model row, **OpenCode default**, passes no `-m` at all, so OpenCode runs whatever model its own config names. Pick a specific model to override it. Pickers list the models your OpenCode install reports, and a model's variants (for example `high` or `max`) appear as its effort choices; a model with no variants has no effort picker.
- **Modes.** *Auto* runs hands-off. *Ask* shows a card for every tool call, where you choose **Allow once**, **Always allow** or **Reject**. *Plan* runs OpenCode's `plan` agent, and anything it still asks to do shows as a card too. Rejecting skips that action and the agent continues without it; a reason you type is passed to the agent. Rejecting also declines the agent's other pending requests in that session. Ask and the cards need OpenCode 2; on OpenCode 1.x every ask is rejected.
- **Steering.** On OpenCode 2, a message you send while the agent is working goes into the running turn, so you can redirect it without stopping it.
- **Questions.** When OpenCode asks you a question, it appears as a card. Pick an option, type your own answer, or pick one and add a note, or **Skip** (optionally with a reason). `agetor answer` handles the same cards from the terminal (it asks for an optional note after a pick; in the dashboard, `n` on an option adds one), with `--reason` and `--skip`.
- **Server.** On OpenCode 2, Agetor starts one OpenCode server for each harness and keeps it running between turns. It stops after about 30 minutes with nothing running, and when you quit, if nothing is running. The old Shared/Standalone choice is gone, and `--opencode-server` is accepted and ignored so existing scripts keep working. Every OpenCode harness gets its own server, and one with its own Home also gets its own OpenCode data.
- **Subagents.** OpenCode's subagents appear as tabs on the task and fill in as they work on OpenCode 2; on OpenCode 1.x they fill in when the turn ends. When a background subagent finishes after the turn and OpenCode carries on by itself, the task moves back to Running, whichever column it was in. *Stop* interrupts the task's background subagents too.
- **To-do progress.** The to-do card and the badge on the task need OpenCode 2's `experimental.todo` setting turned on in your own OpenCode config. Agetor doesn't change your config.
- **Stopping.** *Stop* interrupts the turn, and Agetor settles it anyway if OpenCode hasn't confirmed after about 10 seconds. A message you sent into the turn that OpenCode hadn't picked up yet is sent as the next turn instead. If Agetor can't confirm OpenCode withdrew it, or the task was archived or switched to another harness meanwhile, the message goes to the task's backlog tray for you to resend. Deleting or archiving a task interrupts whatever OpenCode is still running for it, its background subagents included.
- **Importing sessions.** **Repos and folders → Import sessions…** (or `agetor sessions`) lists OpenCode sessions started outside Agetor, for each enabled OpenCode harness and each project folder you've added. A session OpenCode reports as unfinished is refused only if it was also updated in the last 10 minutes; an older unfinished session imports with a status line saying so. A session whose folder no longer exists is listed but can't be imported. Launch-time discovery shares the Claude Code toggle in Settings → General.

### Rovo CLI notes

- **Account and model.** Sign in with `rovo login` in a terminal first. Agetor checks for the CLI at startup. It cannot check your login in advance. Rovo uses its own account and model settings. A separate home directory, effort selection and Plan mode are unavailable.
- **Permissions.** In *Ask*, Agetor shows a card when Rovo requests a decision. Tools your Rovo settings already allow can run without a prompt.
- **Follow-ups.** Agetor asks Rovo to load the previous session by ID. If the CLI cannot load it, the turn fails so you can see that the conversation could not be continued.

### fx notes

- **Versions.** Agetor is tested with fx 0.0.4 through 0.0.15. The fx 0.0.14 and 0.0.15 release binaries need **macOS 15 or later**. Run `fx upgrade` to update.
- **Upgrade to fx 0.0.15.** fx 0.0.14 and older can reject every shell command on some models (for example GLM 5V Turbo) with `invalid_shell_request` / "request must be an object, not a JSON string", in every permission mode. fx 0.0.15 fixes this. Settings → Harnesses and `agetor harness ls` show a notice while an older fx is installed. The first time fx 0.0.15 opens one of your saved fx sessions it converts it to a new format, so going back to fx 0.0.14 may not find sessions opened on 0.0.15.
- **Paused responses on fx 0.0.15.** fx 0.0.15 can no longer resume a paused response, so Agetor offers no *Resume* button and no auto-resume there; send a new message to continue. Older fx keeps both.
- **A first turn that failed early.** fx 0.0.15 keeps a session only once its first turn starts. If that turn failed before it began (for example on an expired login), the next message starts a fresh fx session, with a status line saying the earlier context didn't carry over.
- **Default model.** New fx tasks default to **DeepSeek V4 Flash**. The AI Gateway catalog depends on your account, and pickers show the models yours offers. Tasks and Agents on three retired Gateway models (Qwen3 Coder Plus, Devstral 2 and Claude 3 Haiku) move to DeepSeek V4 Flash when you upgrade.
- **If your own fx now starts in Ask mode.** Earlier Agetor versions sent fx a mode switch at the start of each Auto or Ask turn, and fx 0.0.14 saves that switch into your own fx profile (`~/.fx/settings.json`). Agetor no longer sends it. To reset your profile, run `/permissions` inside fx. Settings → Harnesses and `agetor harness ls` show a hint while your fx profile starts in Ask.
- **Profile MCP servers.** fx 0.0.13 and later load the MCP servers from your own fx profile only when asked to, and Agetor asks by default. To run fx with only the project's servers, turn off **Load profile MCP servers** for that harness in Settings → Harnesses, or run `agetor harness edit <id> --no-profile-mcp`. fx 0.0.15 runs those servers on a new MCP engine: SSE servers no longer connect, a local server gets only basic shell variables (set any others in your fx MCP config), and a signed-in HTTP server needs a fresh sign-in.
- **Auto mode's reviewer.** In *Auto*, an fx reviewer model checks each tool call. If your account can't reach fx's default reviewer, fx holds every tool call. Switch the task to *Full access* or *Ask*, or set `FX_REVIEW_MODEL` to a model your account can use, in the environment of an fx harness you add in Settings → Harnesses.
- **Messages during a turn.** With fx 0.0.13 or later, a message you send while fx is working joins the running turn. If fx doesn't take it before the turn ends, Agetor sends it as the next turn.
- **Background processes.** Agetor runs one fx process per turn, and since fx 0.0.13 the processes fx's shell tool started stop when that process exits. A dev server an agent starts in one turn isn't running in the next one.

### GitHub Copilot notes

- **Install the right `copilot`.** GitHub's CLI is the Homebrew *cask* `copilot-cli` (`brew install --cask copilot-cli`, or `npm i -g @github/copilot`, which needs Node.js 22 or later). AWS Copilot ships a binary with the same name; Agetor recognizes it from `copilot --version` and reports it as not GitHub Copilot CLI instead of launching it. Sign in with `copilot login`.
- **First launch is slow.** The npm build unpacks about 200 MB the first time it runs, so the first status check can show no version until the next refresh.
- **Three modes.** *Auto* runs hands-off (`--allow-all`) and trusts the task's worktree. *Plan* runs `copilot --mode plan`, which plans without editing. *Read-only* passes no allow flags, so Copilot denies file edits and commands that change files (read-only commands still run), and the run can still finish as succeeded. Agetor passes the mode on every turn, so switching a task out of Plan stops planning.
- **Approving a plan.** The plan card shows the plan Copilot wrote. Approving it sends the plan back to Copilot in the message, writes no file into your repo, and switches the task to *Auto* so Copilot can implement it. A task launched from an Agent keeps Plan, because the Agent defines its mode.
- **Default model.** New tasks use **Auto**, Copilot's own model router. A status line in the transcript names the model it actually picked. Effort defaults to *Model default*, which leaves `--reasoning-effort` off.
- **Background agents.** Subagents Copilot starts show up as tabs on the task, like Claude Code's background agents.
- **Messages during a turn.** A message you send while Copilot is working runs as the next turn, in the same Copilot session. After you switch the task to a different Copilot harness, it starts a fresh session instead and says so, because another account can't see the old one.
- **Second account.** An additional GitHub Copilot harness gets its own `COPILOT_HOME`, a separate config and session directory. Run `COPILOT_HOME=<path> copilot login` once to sign it in. Whether Copilot keeps that login separate from your main one isn't verified yet; if both harnesses end up on the same account, set `COPILOT_GITHUB_TOKEN` in the second harness's env instead.
- **Tokens.** A classic `ghp_` token in `GH_TOKEN` or `GITHUB_TOKEN` is dropped before Copilot starts, since Copilot rejects it and it can override a keychain login. To sign in with a token instead of `copilot login`, use `COPILOT_GITHUB_TOKEN`.
- **Skills, MCP servers and custom agents.** Copilot's skills, MCP servers and custom agents (`~/.copilot`, plus `.github/` and `.agents/` in the project) appear in the `/` menu and the Extensions picker. Custom agents get their own *Agents* group.

---

## Install

### Desktop app (macOS, Apple Silicon)

1. Download **[Agetor-arm64.dmg](https://github.com/alamops/agetor/releases/latest/download/Agetor-arm64.dmg)** from the latest release.
2. Drag **Agetor** into Applications and open it.
3. Install at least one [harness](#supported-harnesses) and log in to it the way you normally would (for example, run `claude` once).

The app is signed and notarized by Apple and updates itself. It needs **macOS 14 or later** and nothing besides the harness CLIs you install.

### Desktop app (Windows 11, x64)

1. Download **[Agetor.exe](https://github.com/alamops/agetor/releases/latest/download/Agetor.exe)** from the latest release.
2. Run it. It installs Agetor and opens it (the installer is unsigned; SmartScreen may ask you to confirm).
3. Install at least one [harness](#supported-harnesses) and log in to it the way you normally would (for example, run `claude` once).

Agent hosts, terminals, prompt cards and reconnect-on-restart work the same as on macOS, with no multiplexer to install. On Windows a host runs from a copy of the runtime in your data folder, so an in-app update isn't held up by a running agent. The tray icon reopens the window (or quits) when it is closed while tasks run. If you are updating from v1.2.4, run the new installer instead of updating in the app.

### Desktop app (Linux, x64 and arm64)

1. Install WebKitGTK 4.1 if your desktop doesn't already have it. On Ubuntu or Debian: `sudo apt install libwebkit2gtk-4.1-0 libayatana-appindicator3-1 libnotify-bin` (Fedora: `webkit2gtk4.1 libayatana-appindicator-gtk3 libnotify`; Arch: `webkit2gtk-4.1 libayatana-appindicator libnotify`). The tray icon and notifications need the last two.
2. Download **[Agetor-linux-x64.tar.gz](https://github.com/alamops/agetor/releases/latest/download/Agetor-linux-x64.tar.gz)** (or **[Agetor-linux-arm64.tar.gz](https://github.com/alamops/agetor/releases/latest/download/Agetor-linux-arm64.tar.gz)**) from the latest release.
3. Unpack it and run `./installer`. It installs Agetor under `~/.local/share/` and adds it to your applications menu.
4. Install at least one [harness](#supported-harnesses) and log in to it the way you normally would (for example, run `claude` once).

Agent hosts, terminals, prompt cards and reconnect-on-restart work the same as on macOS, and the app updates itself. The window keeps your desktop's own title bar, and the tray icon reopens the window (or quits) when it is closed while tasks run. Notifications use your desktop's notification service. "Keep Agetor running in the background" and dictation are not available on Linux yet. See [Linux support](docs/architecture/linux.md).

### CLI

macOS/Linux:

```bash
curl -fsSL https://github.com/alamops/agetor/releases/latest/download/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://github.com/alamops/agetor/releases/latest/download/install.ps1 | iex
```

Both installers verify a SHA-256 checksum and install a single `agetor` binary (`/usr/local/bin` or `~/.local/bin` on macOS/Linux, `%LOCALAPPDATA%\Agetor\bin` on Windows). The CLI ships for Apple Silicon Macs, x64 and arm64 Linux, and x64 Windows. The CLI works with or without the desktop app. See [Command-line interface](#command-line-interface) below.

> [!NOTE]
> Agetor ships for **macOS on Apple Silicon**, **Windows 11 x64** and **Linux** (x64 and arm64, with WebKitGTK 4.1).

---

## Quick start

1. Click **New project** and pick its repositories. Any folder on your machine will do, and **Clone repository** gets one from GitHub, GitLab or Bitbucket Cloud.
2. In **Setup**, attach a pipeline or an Agent, and write what it's for. With none attached, tasks run on the orchestrator's own harness.
3. In **Conversation**, choose the harness that leads, and write what you want: "Reports need a CSV export by Friday. Give settings a dark mode too."
4. Watch the tasks appear on the right. Click one to follow its transcript, answer its questions, write to it, review its diff, open a terminal or the browser, and commit and open a pull request.

To hand out a task yourself, click **New task** in the Tasks panel. Pick one or more repositories, write the prompt, choose a pipeline, an Agent or a harness, then **Run task** to start now or **Add to backlog** to keep it for later. In a Git repository, the task gets its own worktree.

---

## Upgrading from 1.x

Agetor 2.0 opens on projects instead of one board. Nothing you had is lost.

- **Your tasks are in one project, Earlier tasks**, with their status, history and worktrees, and it has every folder they use. You can go on with any of them there. Its orchestrator starts only when you write to it, so upgrading costs no usage. Your Agents, pipelines, harnesses and settings stay as they are, and new projects start empty.
- **To work as before,** turn the orchestrator off in the **Setup** of Earlier tasks. Its tasks are then on the board you know. You can do the same in any project, and turn it on again at any time.
- **To go back to 1.x:** before the upgrade changes your database, it keeps a copy beside it, `~/.agetor/agetor-1.x.sqlite`. Quit Agetor, put the copy in the place of `agetor.sqlite`, delete `agetor.sqlite-wal` and `agetor.sqlite-shm`, and start 1.x again. What you did in 2.0 stays in the database you replaced.

| In 1.x | In 2.0 |
| --- | --- |
| The board | The **Tasks** panel on the right, grouped by the same six statuses, or the board of a project without its orchestrator |
| Projects, which were folders | **Repos and folders**. A project is now a selection of them, with pipelines, Agents and skills |
| **New task** in the left rail | **New task** in the Tasks panel, or just write to the orchestrator |
| `agetor projects`, which listed folders | `agetor folders`. `agetor projects` now manages the new projects |
| `agetor add` | The same. The task goes to the project that has its folder, or to the one `--project <name>` names |
| The `agetor` dashboard | One project at a time, with Tab to go to the next |

---

## Pipelines

A **pipeline** chains several [Agents](#orchestrate) into a named, reusable graph of steps. For example, a planner hands off to an implementer, and a reviewer either approves the work or sends it back. You build pipelines on a full-page canvas (the **Pipelines** button in the header, or **Settings → Pipelines**), give each step its own Agent and instructions, and start them like any other task.

```mermaid
flowchart LR
    Plan --> Implement --> Review
    Review -- "changes requested" --> Implement
    Review -- "approved" --> Docs
```

- **For the orchestrator to pick.** **What it's for** says when a pipeline fits. Attach it in a project's **Setup**, where you can write that text again for this project, and the orchestrator uses it when the work matches. You decide there too whether the orchestrator may accept the work at its human steps.
- **Made on demand.** The orchestrator can also put a pipeline together from the project's Agents for one task. Its steps show under the task in the conversation, and **Save as pipeline** keeps it.
- **One task, many agents.** Running a pipeline makes a single task. Each step runs as a hidden task in its worktree. Click any step to read its transcript, chat with it or check its diff, just like a normal task.
- **Structured handoffs.** Each step ends its turn with a small `<handoff>` JSON block: a summary, the files it touched, open questions and which step runs `next`. That block becomes the next step's context.
- **Readable handoffs.** In a step's transcript the block shows as a card instead of raw JSON: a Done/Blocked chip, where the run goes next, the summary, up to six clickable file and link chips, and the number of open questions. **Open** shows the whole handoff in a window — formatted sections, which step it came from and where `next` leads, whether the pipeline used it, **Copy JSON** and a Raw view. File chips open in your default app (right-click for Reveal in Finder or Copy path) and links open in the browser; a file that doesn't exist is dimmed. The run view's history and the next step's prompt show the same card (marked *untrusted* in the prompt, since another agent wrote it), and `agetor logs` prints a short `handoff›` summary. Message search finds the handoff's text, not its JSON keys.
- **Branching, fan-out and loops.** When a step has more than one outgoing edge, it chooses where to go by putting the next step's name (or the edge's label) in its handoff. A step can instead run all of its outgoing steps in parallel, and an edge can loop back to an earlier step. A step with several incoming edges either runs each time one of them hands off, or waits until all of them have. A step cap (25 by default) stops runaway loops.
- **Delegation.** A step can ask the Agents on its delegation list for help. Each helper runs as a hidden task of its own, on its Agent's harness, in the step's worktree, and the step gets the results back. See *Handoff format, delegation and run control* below.
- **Live run view.** The canvas animates as the pipeline runs: the active step pulses, and a token travels along each edge when a handoff happens. The Agents a step may delegate to hang beneath it and follow their helpers; click one to see its helpers and open their transcripts.
- **Blocks instead of guessing.** If a step needs your input, fails, or can't produce a valid handoff even after one automatic reminder, the task moves to **Blocked** with the reason. From there you can retry the step, choose the next step yourself, stop, or restart.
- **Frozen at launch.** A pipeline and its Agents are captured the moment you click Run, so editing or deleting them never affects a run already in progress.
- **Portable.** Export projects, Agents and Pipelines to one JSON file and import them on another machine — from a project's Settings, Settings → Agents, Settings → Pipelines or the Pipelines page (per row, a multi-select, or Export all; import by choosing a file, pasting JSON or dropping the file onto the list), or with `agetor export` / `agetor import`. A pipeline brings every Agent it uses, with its full settings. Each Agent records its harness and the built-in harness that harness wraps, so an Agent on an extra account such as `secondary-claude-code` still imports on a machine without that account: it lands on the built-in Claude Code harness, with a warning. Import shows a preview first — what it will create, which harness each Agent lands on, and the instructions it carries — and then creates everything in one step; in a terminal, `agetor import` prints the same preview and asks before importing (`--dry-run` only previews, `--yes` skips the question for scripts). If something changes on this machine between the preview and the import (a name gets taken, say), the import stops and shows the new preview instead of creating something you didn't confirm. Instructions with invisible characters a preview couldn't show are refused. A name that's already taken becomes `Name (imported)`; nothing local is overwritten.

> [!WARNING]
> Parallel steps, and a step's helpers, share **one** worktree, and nothing stops two of them from editing the same files. Use fan-out only for work that is truly independent, such as docs in one branch and tests in another.

<details>
<summary><strong>Handoff format, delegation and run control</strong></summary>

<br />

A step ends its turn with a block like this. The last block in the turn wins. A tag inside inline code (`` `<handoff>` ``) or a fenced code block is just text, not a handoff, so a step can mention the tag in its prose, and a block wrapped entirely in a code fence gets the one automatic reminder.

```
<handoff>
{
  "purpose": "Add CSV export to the reports page",
  "summary": "Implemented the export endpoint and button; tests pass.",
  "reason": "Ready for review — handing off to the QA step",
  "next": "QA",
  "artifacts": ["src/routes/export.ts"],
  "openQuestions": []
}
</handoff>
```

`next` names a step, or the label of an edge leading out of this step. It only matters when the step has more than one outgoing edge: a single edge is always followed, and a step set to run all of its next steps ignores `next`. A step with no outgoing edges ends its path.

| Action | What it does | CLI |
| --- | --- | --- |
| **Run** | Starts the pipeline. On a blocked or cancelled pipeline, it resumes where it stopped and never starts over. | `agetor start <id>` for the first run; `agetor pipeline retry <ref>` to resume |
| **Retry** | Re-runs the blocked or cancelled step. When the step cap was hit, each Retry adds another full allowance. | `agetor pipeline retry <ref> [--from <step-task>]` |
| **Advance** | Skips the stuck step: you pick the next step, or finish the run. | `agetor pipeline advance <ref> --next <step> \| --finish` |
| **Review** | Decides a Human Step's gate: **Accept** continues to the next step (comment optional), **Return** sends the work back to the previous step (comment required). | `agetor pipeline review <ref> --accept\|--return [--comment <text>] [--next <step>] [--mode fresh\|resume]` |
| **Stop** | From the run view header, stops the whole pipeline. From a single step, stops only that branch. | `agetor cancel <id>` |
| **Restart** | Cancels anything still running and starts over from the first step, discarding the previous run. | `agetor pipeline restart <ref>` |

**Delegation.** A step can list Agents it may delegate to, with an optional cap. A Claude Code, Codex or fx step gets two tools for the launch, `delegate` and `helper_status`; a step on any other harness asks by ending its message with a `<delegate>` block. Claude Code and Codex run those two tools without asking you, in every permission mode.

- A helper runs with its own Agent's settings, including its mode, so it can have more access than the step: a step in *Plan* can delegate to a *Full access* Agent.
- Helpers can't delegate. Each ends with its own `<handoff>`, and one that ends without it counts as failed.
- When every helper from one `delegate` call or block has finished, the step is resumed with one message holding their results.
- The cap is enforced across the step's whole execution (a Retry doesn't reset it). Without a cap, a step can launch as many helpers as it asks for.
- A step that hands off while helpers are still running cancels them, and so do Stop, Retry, Advance and Restart.
- `agetor pipeline status <id>` and `agetor ls --steps` list the helpers.

Deleting or archiving a pipeline task also deletes or archives its steps and helpers.

A **Human Step** is a pause between two steps (or at the end, never first): the task moves to Review, you see the work so far and the last handoff in a review panel, then you either **Accept** (continue, comment optional) or **Return** the work to the previous step (comment required, re-run fresh or resumed).

On your own machine, a step points at the Agent itself, not at its name, so renaming an Agent doesn't break a pipeline. Two Agents can't share a name. An exported file carries the Agents themselves, so names only matter when you import a pipeline file from an older version of Agetor: those files list each step's Agent by name only, and import uses the local Agent with that name.

</details>

---

## Command-line interface

The `agetor` CLI works with the same projects and tasks from your shell. If the desktop app is running, the CLI talks to it. If it isn't, the CLI starts a **headless daemon** that shares the same `~/.agetor` state. A task you add in the terminal shows up in the app, and the reverse is also true. When you open the app later, the daemon hands over to it. A CLI-started daemon shuts itself down after 5 idle minutes. To keep a core running all the time, even with the app closed, see [Keep Agetor running in the background](#keep-agetor-running-in-the-background).

```bash
agetor                       # full-screen dashboard: one project, its orchestrator and tasks, inline compose/answer

# projects · orchestrator
agetor projects                       # list projects (show <name> for one)
agetor projects add <name> [flags]    # make one from folders, pipelines, profiles and skills
agetor projects say <name> <message…> # write to its orchestrator
agetor projects chat <name>           # the conversation with it
agetor projects answer <name>         # answer what the orchestrator asked
agetor projects stop <name>           # stop everything in the project

# create · inspect
agetor add                   # create a task (guided wizard, or --title/--prompt[/--start])
agetor add --issue <url>     # seed a task from a GitHub/GitLab/Bitbucket issue and its thread
agetor add --project <name>  # put the task in a project (left out: the one that has the folder)
agetor add --profile <name>  # launch from a saved Agent profile
agetor add --pipeline <name> # launch a saved Pipeline (its steps supply every agent)
agetor ls [filters]          # list tasks (--column/--agent/--type/--repo/--search/--archived/--all)
agetor ls --steps            # include the hidden step and helper tasks of pipelines
agetor ps                    # running and blocked tasks only
agetor show <id>             # details, runs, pending interactions

# run · converse
agetor start <id>            # run a task
agetor send <id> <msg…>      # message a task (--ref <path> to attach a file; resumes a finished one)
agetor answer <id>           # answer a task that's waiting on you
agetor logs <id>             # stream the conversation (--no-follow · --notify · --rebuild)
agetor commit <id>           # ask the agent to commit everything and push the branch
agetor cancel <id>           # stop the active run
agetor resume <id>           # resume a paused fx response
agetor shell <id>            # open a shell in the task's worktree
agetor diff <id>             # the task's git diff
agetor files <id>            # files the agent sent you

# manage · setup
agetor edit <id> [flags]     # change title, prompt, harness, model, mode, effort, column…
agetor move <id> <column>    # e.g. `agetor move <id> done`
agetor archive <id>          # archive a done task: removes its worktree, keeps its branch; refuses a dirty worktree unless --discard-changes
agetor unarchive <id>        # restore an archived task (re-creates its worktree from the branch)
agetor rm <id> --yes         # delete a task, its worktree and its branch
agetor clone <url>           # clone a GitHub/GitLab/Bitbucket repo and add its folder
agetor projects <sub>        # also: edit | lead | notes | archive | unarchive | rm
agetor folders <sub>         # list | add <path> | rm <path> | branches <path> (the folders Agetor knows)
agetor harness <sub>         # list | add | edit | enable | disable | rm | shell
agetor claude <sub> --task <id>|--harness <id>  # Claude's mcp | plugin | marketplace | skills | permissions | hooks | status | login | …
agetor sessions [ls|import] # list or import Claude Code and OpenCode sessions started outside Agetor
agetor profile <sub>         # ls | show | add | edit | rm | export | import (saved Agents)
agetor pipeline <sub>        # ls | show | rm | export | import | status | retry | advance | restart
agetor export --all --out f  # projects, Agents and Pipelines to a JSON file (--project/--profile/--pipeline <ref> to pick)
agetor import <file>         # preview + confirm, then import (--dry-run, --yes, --harness-map <from>=<to>, --enable-harnesses)
agetor daemon status|start|stop            # the headless core (status also shows the background state)
agetor daemon background [status|off]     # "Keep Agetor running in the background" (on is app-only)
agetor remote [status|off|devices|revoke <device>|revoke-all --yes|log]   # remote access: read it, turn it off, list or revoke phones, read the audit log (on and pairing are app-only)
agetor config [key] [value]  # view or set preferences
```

Every command accepts `--json` for scripting. Short id prefixes (the 8 characters `agetor ls` shows) work anywhere an `<id>` is expected. In the CLI, `--agent` always means the **harness**, and a saved Agent is called a **profile**.

**Dashboard:** `agetor` alone shows one project at a time, with its orchestrator above its tasks. It opens the project that has the folder you are in.

**Dashboard keys:** `tab` next project · `o` write to the orchestrator · `↑/↓` or `j/k` select · `s` run · `x` stop · `m` message · `c` commit and push · `g` answer · `r` resume · `p` show a pipeline's steps · `q` quit.

---

## Keep Agetor running in the background

By default a core only runs while the app is open (or a CLI daemon is up for five idle minutes). Turn on **Settings → General → Keep Agetor running in the background** and Agetor registers a login item (on Windows and Linux an entry that starts with your session). From then on a background core starts at every login and keeps running with the app closed, so tasks and pipelines carry on, and the [Companion app](docs/plans/companion-pairing-requirements.md) can reach this Mac once it ships.

- **It's a switch, off by default.** Only the desktop app can turn it on. You can turn it off from Settings or with `agetor daemon background off`. The first time, macOS shows a "Background Items Added" notice. If you later switch Agetor off in **System Settings › Login Items**, Settings says "Needs approval" and offers **Open Login Items**.
- **The background core never idle-exits.** It's the same headless core the CLI starts, but without the 5-minute idle shutdown. Set `AGETOR_DAEMON_IDLE_MS` to override that.
- **Keeping the computer awake.** **Settings → General → Power** keeps the computer from sleeping while Agetor is open (the default), only while tasks are running, or never. A headless core — including this background one — holds the wake request only while it has agent work, so it can't keep a laptop awake between tasks. The screen can still turn off.
- **The app and the background core take turns.** While the app is open, the login item stays alive but *parked*: it holds no port and no database. When you quit the app (⌘Q), the background core takes over within a second or two and your running tasks keep going. Opening the app again hands the core back. The quit dialog offers **Quit and keep tasks running** (the default) and **Stop all tasks and quit** when tasks are running.
- **Stopping it.** **Agetor › Quit Agetor Completely** (⌥⌘Q), `agetor daemon stop` and the "Quit completely" button in the quit dialog stop the background core until your next login. Settings then shows "stopped, starts again at next login" with a **Start now** button (`agetor daemon start` does the same). Agents survive every one of these, including turning the switch off, because they run in their own hosts, and the next core reconnects to them; `agetor daemon stop --stop-tasks` stops them as well.
- **Updates.** After an in-app update the parked login item restarts from the new bundle and waits up to 30 seconds for the new app before it boots a core.
- **Notifications with the app closed.** A background core (and a CLI-started daemon) posts the same one-per-task notifications as the app. Clicking one opens the app on that task. This needs the app installed in `/Applications` or `~/Applications`, because the notifications are posted by its bundled notification helper.
- **When the switch is unavailable.** It's disabled, with the reason beside it, on non-macOS systems, development builds, unsigned builds, and when Agetor isn't installed in `/Applications` or `~/Applications` (a copy run from a DMG or a download folder counts: move it first). If you move Agetor after turning the switch on, turn it off and on again so the login item points at the new location.
- **Canary and dev builds** run against `~/.agetor-dev` and port `4318` (not `~/.agetor` and `4317`) and register their own login item, `sh.alamops.agetor.canary.daemon`, so trying one never touches your real data. A canary and the release share one row in Login Items.
- **Logs.** The background core writes to `daemon.log` in the data directory, and the login item's own state to `login-daemon.json` (informational only). `agetor daemon status` prints the core, the background state and the last log lines.

**Remote access.** **Agetor › Remote Access…** opens a native confirmation box, the only way to turn remote access on, and turning it on also turns on the background switch. **Agetor › Pair a Phone…** (only in a build that ships the Companion) opens the key helper's own window: you scan its QR code with the Agetor Companion app, type the code the phone shows, choose what that phone may do (respond: read tasks, answer questions, approve plans and stop runs; or operate: also switch accounts and preview files) and confirm with Touch ID. Phones talk to your Mac through an encrypted relay that only ever sees ciphertext, every approval that can run code is signed on the phone over the exact content it showed, and every action is written to a tamper-evident log. In **Settings › Remote access** you can see the phones, revoke one or all, read the log and name this Mac; `agetor remote` does the same from the terminal. No HTTP route, `agetor` command or preference write can turn remote access on, pair a phone or raise its level, so an agent can't open your Mac to a remote client. See [docs/architecture/remote-gateway.md](docs/architecture/remote-gateway.md).

---

## Dictation

Speak into a text field and Agetor types what you said. Press the microphone button inside the box (or **Cmd+D** with the field focused), speak, and press again to stop: the text lands at the caret, ready to edit, and is never sent for you. Hold the button, or hold Cmd+D, for about half a second or more to talk and release to stop. **Escape** cancels a recording. A timer and a sound level show while you speak, and a recording can last up to 10 minutes.

- **Where.** Every prompt box (New Task, the run panel's message box, the issue and conflict dialogs), the other multi-line prose boxes, one-line titles and search boxes. Not dropdown filters, terminal tabs, secrets, paths, numbers or JSON. If you switch task while dictating, the text is added to the original task's draft and a notice says so. **Settings → Dictation** has one switch that hides the microphone everywhere.
- **Languages.** About 99 languages, detected on each recording, or fix one in Settings. Arabic and Hindi are weaker than the rest: expect more mistakes there. Names and terms help: Agetor gives the model your own word list, built-in developer terms and the project's repository, branch and `@`-mentioned file names.
- **Private by design.** Speech is turned into text by an open-source model running on your Mac. Audio is held in memory while you dictate and sent only to a helper program on your own machine; it is never saved, logged or uploaded. The text you dictate is ordinary field text: once it lands in a task's draft it is saved with the task, and anything that holds the `agetor` CLI's token can read it, like the rest of the draft.
- **A one-time download, on your say-so.** The app ships the engine, not the model. The first time you click the microphone, Agetor offers a model and downloads nothing until you press **Download**: **Best accuracy** (Whisper large-v3-turbo, 574 MB, about 730 MB of memory while loaded) or **Light** (Whisper small, 190 MB, a little less accurate). It comes from Hugging Face (`ggerganov/whisper.cpp`, a pinned revision) over HTTPS, is checked against a pinned SHA-256 and the exact size before it is ever used, and a dropped download resumes. After that, dictation works offline. The model unloads after 5 idle minutes. You can remove a model in Settings.
- **Requirements.** macOS 14 or later on Apple silicon. macOS asks for microphone access the first time; if you said no, **Settings → Dictation** links to the macOS setting. To build a release yourself you need **cmake** (`brew install cmake`). A development build (`bun run dev`) never builds the engine: run `bun run vendor:dictation` once (it needs cmake too) to give it one; without it the microphone says dictation isn't available.
- **What a microphone grant means.** Once you allow the microphone for Agetor, terminal tabs run under Agetor's identity, so a program you start there can use it too, and a program there can be the one that triggers the first microphone prompt, which then shows Agetor's dictation wording. With **Keep Agetor's macOS permissions away from agents** turned off, agents and Agetor's background programs run with Agetor's permissions, the microphone included; Settings and the confirmation at launch say so. With it on (the default), agents don't silently inherit the grant. That is not a wall against a program that deliberately relaunches Agetor (the bundled Bun runs a `BUN_OPTIONS=--preload` file), which runs as Agetor.
- **Credits.** [whisper.cpp](https://github.com/ggml-org/whisper.cpp) and ggml (MIT) run the model; the Whisper models come from [OpenAI Whisper](https://github.com/openai/whisper) (MIT, in ggml form from whisper.cpp); speech detection uses [Silero VAD](https://github.com/snakers4/silero-vad) (MIT, ggml conversion by whisper.cpp). Their licences ship with the app in `LICENSES.txt`.

Details for contributors: [`docs/architecture/dictation.md`](./docs/architecture/dictation.md).

---

## How it works

Agetor is an [Electrobun](https://github.com/blackboardsh/electrobun) app: a **Bun** main process that owns the orchestration, and a native web view that renders a **React** UI.

```mermaid
flowchart LR
    UI["Desktop app<br/>(React webview)"] -- "HTTP + SSE" --> Core
    CLI["agetor CLI / TUI"] -- "HTTP + SSE" --> Core
    Core["Bun core<br/>projects · tasks · SQLite · git"]
    Lead["the project's orchestrator<br/>(an agent that only reads)"] -- "project tools" --> Core
    Core -- "your messages, news" --> Lead
    Core -- "socket + log" --> Host["agent hosts<br/>(one detached process per agent)"]
    Host -- "Agent SDK" --> Claude["claude"]
    Host -- "one-shot per turn" --> OneShot["codex · gemini · copilot · opencode 1.x"]
    Host -- "ACP over stdio" --> FX["fx · cursor-agent · agy acp · rovo acp"]
    Host --> OC["opencode serve<br/>(OpenCode 2)"]
    Core -- "HTTP + SSE" --> OC
    Claude --> WT[("git worktree<br/>per task")]
    OneShot --> WT
    FX --> WT
    OC --> WT
```

- **The orchestrator is an agent too.** It is a session of the harness you chose, limited to reading, with tools of Agetor's to start tasks, write to them, ask you, take notes and act on a Git host. Agetor decides what a call may do: it checks your settings and limits, makes the worktree and starts the agent. The orchestrator is woken with news when something happened, so waiting costs no usage.
- **One local API.** The desktop UI and the CLI both talk to the core over HTTP and Server-Sent Events. The API listens only on `127.0.0.1`, and every route except `/health` requires a random token generated at each launch. There are two such tokens: the app's own webview uses one that is never written to disk, and the `agetor` CLI uses a weaker one that is (see [Security model](#security-model)).
- **Drive the real CLI; don't re-implement it.** Claude Code runs through the Claude Agent SDK, which drives your installed `claude` with your own login; its structured output comes from the transcript Claude writes itself. Codex, Gemini CLI and GitHub Copilot run once per turn and resume by session id. OpenCode 2 runs on a server Agetor starts for each harness, and OpenCode 1.x runs once per turn. fx, Cursor and Antigravity talk the Agent Client Protocol to a child process, and Cursor and Antigravity resume by session id too. Each of these runs inside an agent host.
- **Restart-safe by design.** On boot, Agetor reconnects to every agent host that is still alive and replays its log without duplicates; a host that finished while Agetor was closed has its result loaded. Runs whose host and agent are gone move back to **Ready**, so no task is left stuck in Running. Sessions an earlier, `tmux`-based version left running are followed and finished by the first launch of this one.
- **Local persistence.** Projects, tasks, runs, events, harnesses and preferences live in a SQLite database with versioned migrations.

The architecture, rules and gotchas are summarized in [`CLAUDE.md`](./CLAUDE.md), and each subsystem is documented in depth in [`docs/architecture/`](./docs/architecture). Design notes for individual features are in [`docs/plans/`](./docs/plans).

---

## Configuration

Most settings live in the app under **Settings**: General, Harnesses, Stacks, Agents, Pipelines, Git Integration and Saved Prompts. All state is stored under `~/.agetor/`:

```
~/.agetor/
├── agetor.sqlite            # projects, tasks, runs, events, harnesses, agents, preferences
├── agetor-1.x.sqlite        # the copy an upgrade from 1.x made
├── browser/                 # the in-app browser's profiles, pictures and videos
├── agetor-core.json         # 0600: the running core's port + CLI token (how the CLI connects)
├── github-tokens.json       # 0600: git host tokens from Settings → Git Integration
├── worktrees/<task-id>/     # per-task git worktrees
├── harnesses/<id>/          # separate home dir ($HOME, or COPILOT_HOME) for additional-account harnesses
├── attachments/             # files and images attached to prompts
├── issue-threads/           # issue snapshots for tasks started from an issue
├── pipeline-runs/           # handoffs recorded by each pipeline run
├── {codex,gemini,fx,copilot,opencode}-logs/   # per-run structured agent output
├── daemon.log               # headless core log (CLI daemon and background core)
└── login-daemon.json        # the background login item's state (when it is turned on)
```

<details>
<summary><strong>Environment variables</strong></summary>

<br />

| Variable | Purpose | Default |
| --- | --- | --- |
| `AGETOR_DATA_DIR` | Where the database, worktrees and logs live. | `~/.agetor` |
| `AGETOR_API_PORT` | Port for the local API. | `4317` |
| `AGETOR_API_HOST` | Address the headless core's API binds to: `127.0.0.1`, `0.0.0.0` or `::`. Only for running Agetor headless in a container (see below); the desktop app ignores it. | `127.0.0.1` |
| `AGETOR_CLAUDE_BIN` / `AGETOR_CLAUDE_ARGS` | Override the `claude` binary / append extra args. | `claude` on `PATH` |
| `AGETOR_CODEX_BIN` / `AGETOR_CODEX_ARGS` | Same, for Codex. | `codex` on `PATH` |
| `AGETOR_CURSOR_BIN` / `AGETOR_CURSOR_ARGS` | Same, for Cursor. | `cursor-agent` on `PATH` |
| `AGETOR_GEMINI_BIN` / `AGETOR_GEMINI_ARGS` | Same, for Gemini CLI. | `gemini` on `PATH` |
| `AGETOR_FX_BIN` / `AGETOR_FX_ARGS` | Same, for fx. | `fx` on `PATH` |
| `AGETOR_ANTIGRAVITY_BIN` | Same, for Antigravity. | `agy` on `PATH` |
| `AGETOR_COPILOT_BIN` / `AGETOR_COPILOT_ARGS` | Same, for GitHub Copilot. | `copilot` on `PATH` |
| `AGETOR_OPENCODE_BIN` / `AGETOR_OPENCODE_ARGS` | Same, for OpenCode. | `opencode` on `PATH` |
| `AGETOR_ROVO_BIN` / `AGETOR_ROVO_ARGS` | Override the standalone Rovo executable or append space-separated arguments after `acp`. | `rovo` on `PATH` |
| `AGETOR_OPENCODE_TRANSPORT` | Set to `run` to make OpenCode 2 use one `opencode run` per turn, as OpenCode 1.x does, instead of Agetor's managed server. | the managed server |
| `AGETOR_HARNESS_AUTO_ENABLE` | Set to `0` to stop Agetor turning installed built-in harnesses on by itself (see [Supported harnesses](#supported-harnesses)). | on |
| `AGETOR_SKIP_CLI_VERSION_FLOOR` | Set to `1` to skip the per-model minimum CLI version check and the "model not in the CLI's list" check. | unset |
| `AGETOR_COPILOT_ACP_PROBE` | Set to `0` to stop Agetor from asking GitHub Copilot's ACP server for its models (it then reads `copilot help config`). | on |
| `AGETOR_DAEMON_IDLE_MS` | Shut a headless core down after this long with no run and no client (`0` disables). Applies to the CLI-spawned daemon; the background core never idle-exits unless you set this. | `300000` (CLI daemon) |
| `AGETOR_HEADLESS_NOTIFICATIONS` | Set to `0` to stop a headless core posting OS notifications; `1` forces them on. | on (macOS) |
| `AGETOR_LOGIN_ITEM_HELPER` | Path to the `agetor-login-item` helper the CLI and the core use to read or change the login item. | the installed app's helper |
| `AGETOR_LAUNCHED_BY` | Set to `login-item` by the login item for the core it starts (no idle exit, parks on handoff). Don't set it yourself. | unset |
| `AGETOR_LOGIN_ITEM_BUNDLE` / `AGETOR_LOGIN_ITEM_LABEL` | The app bundle and launchd label the login item runs under. Set by its helper; test seams for the supervisor. | set by the helper |
| `AGETOR_LOGIN_DAEMON_CORE` | Test seam: the core entry the login item's supervisor runs instead of the bundled one. | unset |
| `AGETOR_LOGIN_DAEMON_TICK_MS` / `AGETOR_LOGIN_DAEMON_HANDOFF_GRACE_MS` / `AGETOR_LOGIN_DAEMON_UPDATE_GRACE_MS` | Test seams: the supervisor's tick (default 1 s), its wait after the app hands the core back (15 s) and after an update (30 s). | `1000` / `15000` / `30000` |
| `AGETOR_FAKE_LOGIN_ITEM` / `AGETOR_FAKE_REMOTE_ACCESS` | Test seams (set `AGETOR_FAKE_LOGIN_ITEM=1`): replace the macOS login item with a file-backed fake, and start with remote access `on`. | unset |
| `AGETOR_FAKE_KEY_HELPER` / `AGETOR_FAKE_KEY_HELPER_DIR` / `AGETOR_REMOTE_RELAY_URL` / `AGETOR_REMOTE_PUSH_URL` | Companion test seams: the in-process fake key helper (and its state directory) and the relay and push gateway addresses. Honored only outside a release build and only under `NODE_ENV=test` or `AGETOR_E2E_HARNESS_SEAMS=1`; a release bundle contains none of them. | unset |

The bin, home and env overrides you set per harness in Settings take precedence over these variables. The CLI honors `AGETOR_DATA_DIR` and `AGETOR_API_PORT` too, and so do its `--data-dir` and `--port` flags. Test-only switches (fake drivers, API stubs) are documented in [`CLAUDE.md`](./CLAUDE.md) and the per-harness docs in [`docs/architecture/`](./docs/architecture).

**Running headless in a container.** The API binds to `127.0.0.1` by default, and a Docker port mapping can't reach a loopback-only listener inside the container. Set `AGETOR_API_HOST=0.0.0.0` (or `::`) in the container so the published port works. The headless core (`agetor daemon`) accepts only `127.0.0.1`, `0.0.0.0` or `::`, and refuses to start on anything else: the CLI inside the container connects over `127.0.0.1`, which a specific address such as the container's own IP, or `localhost`/`::1` (IPv6-only), would break. The desktop app always stays on `127.0.0.1`.

A wildcard bind is protected **only by the bearer tokens**, and the API speaks plain HTTP, so they travel in cleartext. Agetor logs a warning about this at startup. Publish the port to `127.0.0.1` on the host so nothing beyond your machine can reach it, and never publish it more widely. To reach the API from another machine, use an SSH tunnel or a TLS-terminating proxy (the Companion app does not use this port at all: it connects through an encrypted relay, and the gateway adds no listener):

```bash
docker run -e AGETOR_API_HOST=0.0.0.0 -p 127.0.0.1:4317:4317 <your-agetor-image>
```

```yaml
services:
  agetor:
    image: <your-agetor-image>
    environment:
      AGETOR_API_HOST: 0.0.0.0
    ports:
      - "127.0.0.1:4317:4317"
```

The CLI token changes on every launch and is written to `agetor-core.json` in the data directory. The app's own token is never written to disk. A headless core doesn't have the app's native layer, so the routes that need it (terminal tabs, file preview, screenshots, attachments, saving an export bundle) answer the CLI token with `403` (`desktop-only`), while routes that only make sense in the desktop app (native file dialogs, opening a path or URL, window focus, updates, quit) keep answering `501`. If you drive a headless core from your own scripts with the file token, only the CLI's routes will work. To reach the others, start the core with `AGETOR_API_TOKEN` set and send that value instead.

</details>

---

## Security model

- **Agents run with your privileges.** Each harness runs with your full user privileges in the task's directory, exactly as it would if you launched it yourself. Agetor adds no sandbox beyond what the CLI provides. The default modes are hands-off; pick an *Ask* or *Read-only* mode for tasks where you want approvals.
- **Your agents can read the CLI's token.** `agetor-core.json` holds the token the `agetor` CLI uses. Any program running as you, your agents included, can read it, just as it can read your other files. That token only does what the CLI does: create and drive tasks, answer prompts, manage harnesses, agents and pipelines. It can't open terminal tabs, show your files in the app, use the native dialogs, or turn off permission isolation. Those need the app's own token, which is never written to disk.
- **Agetor's macOS permissions stay with Agetor.** Agents and every program Agetor starts in the background (git, harness checks) run as responsible for themselves, so they don't inherit the permissions you granted Agetor, such as Automation or Documents. Only Settings in the app can turn this off, and Agetor asks you again at the next launch. If you allow the microphone for dictation, this is what stops agents inheriting it silently. It is not a wall: terminal tabs still run under Agetor's identity (one can trigger the first microphone prompt, which shows Agetor's dictation wording), and a program that deliberately relaunches Agetor runs as Agetor too.
- **Only local, authenticated access.** The API binds to `127.0.0.1` and requires a random token generated at each launch. A website you visit can't read its tokens, so it can't drive an agent run.
- **The orchestrator only reads.** It can't change files, and it has no shell of yours: only Codex keeps one, in a sandbox that refuses writes and the network. [Supported harnesses](#supported-harnesses) says how each one is held to that.
- **What waits for your OK.** In a new project: merging and closing a pull request, and comments, reviews and issues in a repository everybody can read. Pushing a task's branch and opening its pull request don't wait, and releases and deleting are off. You change this in the project's **Settings**. These switches hold the tools Agetor gives an agent, not the agent's shell: a task that has your shell also has your `git` and `gh`, and is asked in its prompt to keep to them.
- **Text from strangers starts nothing.** Issue and PR text pulled into a prompt is marked as untrusted, and the agent is told not to follow instructions found inside it. The orchestrator is held to more than that: once it has read a comment by somebody who can't write to the repository, or a page on the internet, every task it starts and everything it does waits for you, until you trust that text.
- **The browser is not your browser.** The one in the app has profiles of its own, and agents work in it signed out until you give them a profile.
- **Minimal network use.** The only network calls Agetor itself makes are update checks against GitHub Releases, the git host APIs you configure, quota lookups against your harnesses' own providers, and downloads you press a button for: a speech model from Hugging Face, a Chrome from Google for the in-app browser, and the helper tools for simulators from npm. Dictation itself makes none. The in-app browser opens the pages you, a task or an orchestrator open in it.

Found a vulnerability? Please report it privately to **alamo@alamoweb.com.br** instead of opening a public issue.

---

## Contributing

Issues and pull requests are welcome, including AI-assisted and fully vibecoded ones. Agetor itself is built almost entirely by Claude Code running inside Agetor. Hold your PR to the same bar as a hand-written one: tests green, types clean, and a description that makes the *why* obvious.

### Development setup

You'll need [Bun](https://bun.sh) ≥ 1.3.5, Git, and at least one harness CLI.

```bash
git clone https://github.com/alamops/agetor.git
cd agetor
bun install
bun run dev:hmr        # Vite (HMR) + Electrobun, using ~/.agetor-dev on port 4318
```

The dev scripts use their own data directory (`~/.agetor-dev`), so work in progress can't touch the state of your installed app. `bun run wipe:dev` resets it. Changes to the webview hot-reload; changes under `src/bun/` require a restart.

```bash
bun run typecheck                               # tsc --noEmit — must be green
bun test                                        # unit and integration tests (Bun test runner)
bun test src/bun/orchestrator.test.ts           # a single file
bun node_modules/@playwright/test/cli.js test   # end-to-end tests (Playwright)
bun run test:e2e:v2                             # the ones for projects, which also run on every system in CI
bun run build:cli                               # standalone CLI binary → artifacts/
```

`bun run build` produces the signed, notarized `.app` and requires a Developer ID identity, so only maintainers need it. It also builds the dictation helper, which needs **cmake** (`brew install cmake`); without cmake a release build fails. `bun run dev` never builds the helper and still works, but has no dictation until you run `bun run vendor:dictation` once (cmake required).

### Conventions

- **Read [`CLAUDE.md`](./CLAUDE.md) first.** It covers the architecture, the rules every change must keep and the known traps, and its topic map points to the [`docs/architecture/`](./docs/architecture) doc for each subsystem. Reading it, and the doc for the area you're changing, is the single most useful thing you can do before your first PR.
- **Tests for behavior changes.** Test files set `AGETOR_DATA_DIR` to a temp directory at the **top** of the file, not in `beforeAll`, so they never touch a real database. Use a temp git repo, or `isolation: "none"`, so tests never create real branches.
- **Never edit an applied migration.** Add a new numbered file to `src/bun/migrations/` and append it to `index.ts`.
- **Keep `src/shared/` free of runtime imports.** Both processes import it.
- **Use semantic theme tokens in the UI.** Write `text-success`, `bg-warning/10` and so on, never literal palette classes. The UI has to work in both light and dark themes.

### Adding a harness

1. Extend the `AgentKind` union and add an entry to `AGENT_OPTIONS` in `src/shared/types.ts`, along with the other per-kind tables there (default model and effort, effort support, Code/Plan mode).
2. Add a migration that widens the `harnesses.kind` check, seeds the built-in row and adds a session id column to `runs`.
3. Teach `resolveBin`, `harnessEnv`, `buildCommand` and `spawnAgent` in `src/bun/agents.ts` how to launch it, and add a driver if it needs one (see `copilot-exec.ts`, `codex-exec.ts`, `fx-acp.ts` or `rovo-acp.ts`, which run on an agent host).
4. Add availability and install hints in `src/bun/agent-status.ts`, and model discovery in `src/bun/agent-discovery.ts`.
5. Wire the follow-up queue, restart reconnect (the host boot row in `reconcileOrphans`) and session id handling in `src/bun/orchestrator.ts`, then the Settings, onboarding and picker surfaces in the webview and the e2e fixtures.

The type checker catches most of the tables, and the dispatch functions end in an exhaustive check for an unhandled kind, but the hand-edited lists don't, so a new kind isn't picked up everywhere automatically. [`docs/architecture/harnesses.md`](./docs/architecture/harnesses.md#adding-a-new-agent-kind) has the full checklist.

---

## Roadmap

- Graduating fx, GitHub Copilot and Rovo CLI from experimental to stable.
- More harnesses as new agent CLIs mature.

Have an idea? [Open an issue](https://github.com/alamops/agetor/issues).

---

## Acknowledgements

- [Electrobun](https://github.com/blackboardsh/electrobun) and [Bun](https://bun.sh): the runtime Agetor is built on.
- [Claude Code](https://github.com/anthropics/claude-code), [Codex CLI](https://github.com/openai/codex), [Cursor CLI](https://cursor.com/cli), [Gemini CLI](https://github.com/google-gemini/gemini-cli), [fx](https://fx.sh), [Antigravity CLI](https://antigravity.google), [GitHub Copilot CLI](https://github.com/github/copilot-cli), [OpenCode](https://opencode.ai) and [Rovo CLI](https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta) are the agents Agetor orchestrates.
- The Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`): how Agetor drives Claude Code.
- [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (MIT), the [Whisper](https://github.com/openai/whisper) models by OpenAI (MIT) and [Silero VAD](https://github.com/snakers4/silero-vad) (MIT): the speech-to-text behind [Dictation](#dictation).
- [React](https://react.dev), [React Flow](https://reactflow.dev), [dagre](https://github.com/dagrejs/dagre), [Motion](https://motion.dev), [shadcn/ui](https://ui.shadcn.com), [Tailwind CSS](https://tailwindcss.com), [Lucide](https://lucide.dev), [Sonner](https://sonner.emilkowal.ski), [xterm.js](https://xtermjs.org), [Ink](https://github.com/vadimdemedes/ink) and [Clack](https://github.com/bombshell-dev/clack): the UI and TUI stack.

## License

[MIT](./LICENSE) © 2026 Alamo Saravali
