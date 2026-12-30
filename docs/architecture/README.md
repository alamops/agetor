# Architecture reference

One doc per subsystem of agetor, covering its contract, invariants, edge cases and test seams. [`CLAUDE.md`](../../CLAUDE.md) keeps the rules every change needs and the [Topic map](../../CLAUDE.md#topic-map), which says which doc to read before touching which files. Design history and decisions for individual features stay in [`docs/plans/`](../plans/).

These docs used to be sections of one long `CLAUDE.md`, which grew past the size Claude Code loads. They were moved out nearly word for word. Line breaks were added at sentence boundaries, so long paragraphs stay readable and greppable; references to other sections of the old file ("item 19 above", "the fx bullet") became links; and the env-override list and the migration how-to now live only in `CLAUDE.md`. Keep each doc current in the same change as the code it describes.

## Where the old CLAUDE.md sections went

Code comments cite these docs by path (`docs/architecture/<doc>.md`); `src/bun/claudemd-citations.test.ts` fails on a numbered CLAUDE.md citation in `src/`, `e2e/`, `scripts/` or `native/`. `docs/plans/` and older commits still cite the old numbering, such as "CLAUDE.md item 19" or "CLAUDE.md §5". They map here:

| Former CLAUDE.md section | Doc |
|---|---|
| "Stack and architecture": the localhost HTTP API, tokens and route-policy paragraph | [security.md](security.md) |
| "Orchestration flow" items 1–6 (§5 boot reconciliation, §6 PATCH allow-list) | [task-lifecycle.md](task-lifecycle.md) |
| item 7, Messages backlog | [messages-backlog.md](messages-backlog.md) |
| item 8, Unread indicator | [unread-indicator.md](unread-indicator.md) |
| item 9, Task context menu | [task-context-menu.md](task-context-menu.md) |
| item 10, Tasks from issues | [issue-tasks.md](issue-tasks.md) |
| item 11, Shared task-composition modules | [prompt-composer.md](prompt-composer.md) |
| item 12, `@` file references | [at-file-references.md](at-file-references.md) |
| item 13, Tagged user messages | [tagged-user-messages.md](tagged-user-messages.md) |
| item 14, Markdown images in transcripts | [markdown-images.md](markdown-images.md) |
| item 15, Agents (agent profiles) | [agent-profiles.md](agent-profiles.md) |
| item 16, Bounded spawn await on send/start | [core-responsiveness.md](core-responsiveness.md) |
| item 17, Pasted-content wrapper | [pasted-content.md](pasted-content.md) |
| item 18, Clone repository | [clone-repository.md](clone-repository.md) |
| item 19, Pipelines | [pipelines.md](pipelines.md) |
| New with v2 (no old section): projects, "crews" in code | [crews.md](crews.md) |
| New with v2 (no old section): a project's orchestrator, its "lead" in code | [crew-lead.md](crew-lead.md) |
| New with v2 (no old section): the MCP servers of a project, "connections" in code | [connections.md](connections.md) |
| New with v2 (no old section): the browser in the app | [browser.md](browser.md) |
| New with v2 (no old section): phones and tablets in the browser panel | [devices.md](devices.md); how their lines are kept in [security.md](security.md) |
| New with the Companion (no old section): the relay Agetor runs on Cloudflare | [relay.md](relay.md) |
| New with the Companion (no old section): the push gateway Agetor runs on Cloudflare | [push-gateway.md](push-gateway.md) |
| item 20, Agents + Pipelines bundle | [bundle.md](bundle.md) |
| item 21, Native notifications | [notifications.md](notifications.md) |
| item 22, Always-on host | [always-on-host.md](always-on-host.md) |
| New with the Companion (no old section): the remote gateway, the router and its class rules, signed decisions, the audit log (the phone terminal was removed), ship-dark | [remote-gateway.md](remote-gateway.md); the keys, trust and invariants in [security.md](security.md) |
| New with the Companion (no old section): the iPhone and iPad app in `apps/ios/` | [companion-ios.md](companion-ios.md) |
| New with voice dictation (no old section): the helper and its protocol, the model downloads, the `dictate` prop, the controller and its sinks, the microphone entitlement and release checks | [dictation.md](dictation.md); the trust shape in [security.md](security.md), the run panel's sink contract in [run-panel.md](run-panel.md), the seams in [testing-seams.md](testing-seams.md) |
| Windows support (no old section): the platform/command layer, the host's runtime copy, ConPTY terminals, notifications, background host, release build and the explicit POSIX test skips | [windows.md](windows.md) |
| Linux support (no old section): runtime requirements, the Linux build and release workflow, the boot smoke test, reveal-in-file-manager, the terminal launcher, notifications, what is not available yet | [linux.md](linux.md) |
| New with the agent host (no old section): what an agent host is, its four modes, the files, protocol, liveness, boot reconciliation, how a Claude run ends, the lifecycle matrix, queued messages, folder trust, driving Claude through the SDK, old tmux sessions, usage meters, how to test it, release notes (draft) | [agent-host.md](agent-host.md) |
| New with the Claude extensions manager (no old section): which MCP servers a Claude launch may start, approvals of a repository's servers, duplicate connectors, the edits of Claude's configuration, the `/claude-ext` routes, `agetor claude` and the window | [claude-extensions.md](claude-extensions.md); what it protects in [security.md](security.md), the host's `request` command and `ext-session` child in [agent-host.md](agent-host.md), the stub and the e2e helpers in [testing-seams.md](testing-seams.md) |
| New with keep-awake (no old section): the `keepAwake` preference and its three modes, the per-OS sleep helper and its lifetime, boot wiring and failure behavior | [keep-awake.md](keep-awake.md) |
| "Importing Claude Code / OpenCode sessions started outside Agetor" | [session-import.md](session-import.md) |
| "Agent command shape": intro, auto-enable, session-id scoping, defaults, speed tiers, `AGENT_OPTIONS` | [harnesses.md](harnesses.md) |
| Harness account stacks (backup accounts, automatic failover) | [harness-stacks.md](harness-stacks.md) |
| "Agent command shape": the env overrides, test stubs and fake drivers | [CLAUDE.md § Agent kinds at a glance](../../CLAUDE.md#agent-kinds-at-a-glance) |
| "Agent command shape": the bullet for one kind (the "fx bullet", …) | `harness-<kind>.md`: [claude-code](harness-claude-code.md), [codex](harness-codex.md), [cursor](harness-cursor.md), [gemini](harness-gemini.md), [fx](harness-fx.md), [antigravity](harness-antigravity.md), [copilot](harness-copilot.md), [opencode](harness-opencode.md) |
| "To add a new agent kind" checklist | [harnesses.md § Adding a new agent kind](harnesses.md#adding-a-new-agent-kind) |
| "Claude session lifecycle" (it described the tmux driver; now the SDK host) | [harness-claude-code.md](harness-claude-code.md) and [agent-host.md](agent-host.md), except the macOS TCC disclaim bullet, now in [security.md](security.md) |
| "Persistence" | [persistence.md](persistence.md); the how-to for adding a migration is in [CLAUDE.md § Persistence, in brief](../../CLAUDE.md#persistence-in-brief) |
| "Things that will trip you up": the `RunPanel` bullet | [run-panel.md](run-panel.md) |
| "Things that will trip you up": main thread, event-loop-lag monitor, busy banner, real-watcher seam | [core-responsiveness.md](core-responsiveness.md) |
| New with the non-blocking core (no old section): the database and transcript workers, named ops, `core.log`, the task-list delta and push, the benchmark | [core-responsiveness.md](core-responsiveness.md); the connection, pragmas and migration 093 in [persistence.md](persistence.md); the worker test seams in [testing-seams.md](testing-seams.md); `core.log` redaction and the worker threads in [security.md](security.md) |
| "Things that will trip you up": `POST /refs/pick` and the fake-pick seam | [testing-seams.md](testing-seams.md) |

The rest of the old file (what this is, commands, UI conventions, the remaining traps and the JubarteAI section) is still in `CLAUDE.md`.
