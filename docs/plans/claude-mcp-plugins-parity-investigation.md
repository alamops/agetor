# Investigation: manage Claude's MCP servers, connectors, plugins and skills from Agetor

| Field | Value |
| --- | --- |
| Date | 2026-12-16 |
| Change | Give Claude tasks, which now run through the Agent SDK, what the terminal's `/mcp`, `/plugin` and `/skills` give: see status, sign in, reconnect, turn on or off, add, install. This brief informs what to build and what is feasible. |
| Agents | 2 codebase, 1 web docs; 9 spikes run by the main agent |
| Flags | none |
| Baseline | `42aaa33e` = `origin/main`. `@anthropic-ai/claude-agent-sdk` 0.3.337, installed `claude` 2.1.348, macOS arm64 |

Client, ticket and account names are left out on purpose. "Plugin X" below is a marketplace plugin with an HTTP MCP server, and "connector X" is the claude.ai connector for the same service.

## 1. What we know

### 1.1 The report has two causes

The agent could not load plugin X's tools, waited about three minutes, then told the user to "run `/mcp` and reconnect". `/mcp` answered only `25 MCP servers: 0 connected, 3 connecting, 22 not connected, 0 disabled. Use /mcp in the terminal for details.`

1. **There is nowhere to manage anything.** Under the SDK, Claude switches its own panels off (§2, S6). Agetor shows the text and offers nothing else.
2. **A Claude Code bug removed a server that was working.** Plugin X was signed in and healthy. When a plugin's MCP server and a claude.ai connector share a URL, the terminal keeps the plugin, while the SDK keeps the connector. That connector was not signed in, so its tools were missing. Waiting could never have fixed it, and "reconnect the plugin" could not either, because the plugin is not in the session's list at all.
   - Upstream: anthropics/claude-code #111610 (open, SDK and `-p`), #97677 (open, VS Code), #91847 (closed as stale, not fixed). No fix appears in the changelog up to 2.1.349.
   - Two of the owner's four Claude accounts each lose one plugin server this way.

The `3 connecting` part is normal. That message started a new session, and `/mcp` ran two seconds later.

### 1.2 How a Claude task runs today

- `buildClaudeLaunch` (`src/bun/claude-sdk-options.ts`) builds the launch and `buildSdkOptions` (`src/bun/host/claude-sdk-mode.ts:199`) turns it into SDK options. `settingSources` is user, project and local, so the user's servers, plugins and skills do load. The SDK `settings` option carries only `fastMode` and `env` (`claude-sdk-mode.ts:224`).
- The only host commands are those in `HOST_COMMAND_TYPES` (`src/bun/host/protocol.ts:212`): prompt, answer, interrupt, stop-task, set-mode, set-model, set-effort, stdin-line, stop.
- **No command can return data.** The host sends only ready, ack, record and error, and `HostModeHandle.command` returns void (`src/bun/host/mode.ts:24`). A result is inferred from later log records, with a 10 s wait (`watchResult`, `claude-sdk-driver.ts:573`). Returning MCP status needs a new reply frame through `protocol.ts`, `socket-server.ts`, `main.ts`, `mode.ts`, `client.ts` and the driver.
- A host left over from an older build answers an unknown command with `error` (`socket-server.ts:265`). It is neither logged nor run. Show "restart this session" for it. Do not raise `HOST_PROTOCOL`: old hosts accept only 1.
- Discovery (`GET /agent-discovery`, `src/bun/commands.ts:1231`) reads config files. It has no status, no sign-in state, no connectors, no marketplaces, no disabled plugins, and no plugins installed with `local` scope. The row types are duplicated in `commands.ts:40` and `src/mainview/lib/api.ts:217`.
- `ExtensionPicker.tsx` inserts text only. The built-in slash list leaves `/mcp` out on purpose (`commands.ts:202`).
- An MCP server's link request does become a card (`claude-cards.ts:109`), but the link is plain text inside a `<pre>` (`RunPanel.tsx:10367`) with no button. `POST /open-external` exists (`server.ts:8062`, app only) and could open it.
- With no open run, an MCP request is parked and no card appears (`claude-sdk-driver.ts:1267`).

### 1.3 Today's workarounds

- The per-task Terminal tab opens the user's shell in the worktree, but without the task's account environment (`src/bun/terminals.ts`, `childEnv` only). `claude` there uses the default account.
- Settings → Harnesses → Open in Terminal uses the right account but not the task's folder (`buildHarnessTerminalCommand`, `agents.ts:553`).
- Neither mentions MCP or plugins.

### 1.4 Contract

- There is no PRD. The contract is the task text: "Claude experience in SDK similar to what we have in terminal … configure and connect MCPs, plugins available in Claude Code marketplace, skills, connectors, etc."
- `docs/specs/session-survival.md:84` promised "Terminal-only slash commands: show a clear message instead of failing silently". It has no row in the migration plan's completeness ledger (`docs/plans/agent-host-claude-sdk.md`), and no code for it was found. That plan never mentions `/mcp`, `/plugin` or connectors.

### 1.5 Standards that apply

- Every route needs a `ROUTE_POLICY` entry. An agent can read the CLI token, so adding, installing and signing in should be app-only (`callers: "app"`). Any `app+cli` read must drop headers and environment values. `remote` defaults to none (`CLAUDE.md`, `docs/architecture/security.md`).
- Every spawn goes through `coreSpawn` with `childEnv`. Only `launchHost` starts a host, and the core never loads the SDK (`docs/architecture/agent-host.md`).
- No clock may end work (`no-time-limits.test.ts`). Bounding a request the user made is allowed.
- Agetor adds no text of its own to a message, so use control calls, not an injected `/mcp` prompt.
- `harness-claude-code.md:65` says slash commands are never intercepted. Opening a panel when the user types `/mcp` changes that rule and needs the owner's agreement.
- No new event stream in the webview: forward through `App.tsx`. `RunPanel` is never remounted, so per-task state needs a reset line.
- Write production database calls against `db-async.ts`, use theme tokens, and follow the popover and Escape contract.

### 1.6 Runtime and trust

- There is one core per data folder and one host process per Claude session. Hosts outlive the core. Idle sessions can be released (cap, or the keep-awake setting), and that review does not count a control call in flight, so it could end a session in the middle of a sign-in.
- **Security gap, measured:** an unapproved server in a repository's `.mcp.json` starts on its own under the SDK. The terminal holds it at "Pending approval". In Agetor the only gate is the folder trust card, which lists paths and says nothing about servers (`src/shared/tmux-choice-class.ts:66`).
- Status rows include each server's URL and headers. The `claude-sdk` host log has no redaction, so status must never be written as a log record.

## 2. What we proved

No spike sent a prompt to a model. S1 to S5 used the owner's real accounts and only read them. S6 to S9 used a temporary `CLAUDE_CONFIG_DIR`, a local fake OAuth server and a local marketplace, all removed afterwards.

| # | Question | Verdict | Evidence |
| --- | --- | --- | --- |
| S1 | Can the failure be reproduced outside Agetor? | Yes | An SDK session on the same account: `pending=3 needs-auth=22` at 0.8 s, settling at `connected=3 needs-auth=22`. Plugin X is missing and connector X is `needs-auth`. Claude's debug log: `[MCP] Lazy dedup: suppressing 1 plugin server(s) that duplicate claude.ai connectors` |
| S2 | Does the terminal do the same? | No, the opposite | Same account and folder, real terminal UI: plugin X connected with 26 tools, connector X "hidden — same URL as your server" |
| S3 | Is there a launch-time fix? | Yes | SDK `settings: {deniedMcpServers: [{serverName: "claude.ai X"}]}`: the plugin connects with 26 tools, the other 24 connectors stay, nothing is written to disk. `ENABLE_CLAUDEAI_MCP_SERVERS=false` and `disableClaudeAiConnectors: true` also work but drop every connector. `MCP_CONNECTION_NONBLOCKING`, `CLAUDE_CODE_ENTRYPOINT=cli` and `settings.disabledMcpServers` do not help |
| S4 | Can that fix be applied to a running session? | No | `applyFlagSettings` followed by `reloadPlugins` changed nothing. It needs a new session (resume) |
| S5 | Can a connector be signed in from the SDK? | Partly | `mcpAuthenticate("claude.ai …")` returns a `https://claude.ai/api/organizations/…/mcp/start-auth/…` URL with `callbackExpected: false`. The page was not opened, so the step after it is unproven |
| S6 | Which slash commands work under the SDK? | Few | Not available: `/plugin`, `/skills`, `/hooks`, `/permissions`, `/login`, `/status`, and `/mcp reconnect`, `enable`, `disable`. Work as text: `/mcp` (counts only), `/reload-plugins`, `/reload-skills`. None cost a turn. `/doctor` goes to the model |
| S7 | Can an OAuth MCP server be signed in on a live session? | Yes | `mcpAuthenticate` returned a URL in about 0.5 s. Claude ran its own localhost callback and the server went `needs-auth` → `connected` with no restart. A custom redirect also works: `mcpSubmitOAuthCallbackUrl`, then `reconnectMcpServer`. `mcpClearAuth` signs out. `toggleMcpServer` and `reconnectMcpServer` work, and errors are clear (`Server not found`, `Server type "stdio" does not support OAuth`) |
| S8 | Can a plugin be installed into a live session? | Yes | `claude plugin install … --json`, then `reloadPlugins()`: the skill appeared at once and the MCP server went `pending` → `connected` within 3 s. Disable plus reload removed it |
| S9 | Do changes reach other sessions, and where are they stored? | No; per repository | A sign-in in session A left session B at `needs-auth` until B called `reconnectMcpServer`. A toggle in A did not change B. `claude mcp add` (local scope) run in a git worktree is stored under the source repository, so it follows the repository |

Also measured:

- A session with no prompt, hooks off and `persistSession: false` starts in 0.3 to 2.7 s and answers status, sign-in and toggle calls. Settings can therefore manage an account with no task running.
- `claude mcp list` is not a reliable status source. It reported 11 servers connected where the SDK session had 3, and it has no `--json`.
- `claude mcp login` refuses to run without a terminal.
- `claude plugin` commands have `--json`. One plain-text install took 27 s where `--json` took under 1 s. Always pass `--json`.
- `mcpAuthenticate`, `mcpSubmitOAuthCallbackUrl` and `mcpClearAuth` exist in `sdk.mjs` but not in `sdk.d.ts`, and the docs say the SDK does not run an interactive OAuth flow. They are unsupported API.

## 3. What we're assuming

| Assumption | If it is wrong |
| --- | --- |
| Control calls answer while a turn is running | The panel must wait for idle, or say so |
| After signing a connector in on claude.ai, `reconnectMcpServer` is enough | It needs `reloadPlugins` or a session restart |
| `deniedMcpServers` passed by the SDK adds to the user's own list and does not replace it | Agetor must merge the two lists itself |
| The three untyped SDK methods stay in later releases | Sign-in falls back to a terminal. Detect them at run time |
| Older `claude` versions answer these requests | Set a minimum version, and show a message below it |
| Windows and Linux behave the same | Every spike ran on macOS |

**Trap:** do not fix the duplicate by turning the connector off. A comment on #97677 reports that a connector disabled through `/mcp` leaves the session with neither copy. Not re-tested here.

**Not run:** the "would the tests notice" spike. From reading, they would not: the Claude stub answers `mcp_status`, `reload_plugins` and `reload_skills` with `{}` and rejects the other MCP requests (`src/bun/fixtures/claude/claude-stub.ts:847`).

## 4. What we must ask the owner

1. **Where does it live?** Recommended: one manager, opened from a task (live status) and from Settings → Harnesses (per account, no task needed).
2. **Should Agetor apply the terminal's rule for duplicates?** Recommended: yes, automatically at launch, plugin wins, and show the hidden connector in the panel as the terminal does.
3. **What should typing `/mcp`, `/plugin` or `/skills` do?** Recommended: open the manager in the app instead of sending the text. This changes the "nothing is intercepted" rule.
4. **Should an unapproved project `.mcp.json` server need approval, as in the terminal?** Recommended: yes. Today it starts as soon as the folder is trusted.
5. **How far do plugins go?** Recommended: browse, install, update, enable, disable, uninstall, set options, and add or remove marketplaces. A plugin that installs by running a command must show that command first.
6. **Default scope for what the user adds?** Recommended: ask each time, with "all my projects" (user) preselected. Claude's own default for MCP servers is this repository only (local).
7. **Account stacks.** The mirror copies servers and plugins from the primary to its backups and can overwrite an edit made on a backup. Recommended: edit the primary and mirror again. Sign-ins stay per account.
8. **Should a change reach the account's other running sessions?** Recommended: yes, reconnect idle ones now and busy ones when their turn ends.
9. **Is it acceptable to rely on untyped SDK methods for sign-in?** Recommended: yes, detected at run time, with a terminal fallback. No supported route that works without a terminal was found.
10. **How far does "etc." go?** Recommended: MCP servers, connectors, plugins and skills now, and a clear message for `/hooks`, `/permissions`, `/status` and `/login`. Claude only, not the other agents.
11. **CLI and phone?** Recommended: read-only status in the CLI, nothing on the phone in this change.
12. **Order with `fix/agetor-claude-code-builtin-skills-tools`.** It has 53 changed files, uncommitted, including the same host, protocol, driver, route and composer files, and it adds migration 104. Recommended: land it first.

## 5. Completeness inventory

- **Host control path:** `host/protocol.ts`, `host/mode.ts`, `host/main.ts`, `host/socket-server.ts`, `host/client.ts`, `host/claude-sdk-mode.ts`, `claude-sdk-driver.ts`
- **Launch:** `claude-sdk-options.ts` (`BuildClaudeLaunchInput`, the `settings` field), `ClaudeLaunch` in `host/protocol.ts`, the allow-list in `buildSdkOptions`, `spawnClaudeOnHost` in `agents.ts`
- **Running `claude` for an account:** `resolveBin`, `harnessEnv`, `claude-launch-env.ts`, `coreSpawn`. `runCapture` (`discovery/spawn-probe.ts:119`) drops stderr and the exit code, so it needs a variant. The precedent for a session with no task is the usage one-shot (`usage/claude-usage.ts`)
- **New code must be wired into:** the `routes:` object in `server.ts`, `route-policy.ts`, `orchestrator.ts`, `lib/api.ts`, `SETTINGS_SECTIONS` (`lib/settings-dialog-view.ts:4`) and its switch in `SettingsDialog.tsx`, the single event handler in `App.tsx`
- **UI entry points:** the RunPanel header row and notice strip, the "Command output" bubble (`MessageSegments.tsx:74`), the `ExtensionPicker` footer (both variants and the empty state), `HarnessAccountRow`, the MCP link card
- **Types:** move `AvailableCommand` and `AvailableExtension` to `src/shared/types.ts` and add status, scope and source
- **Caches to refresh after a change:** `useAgentCapabilities` (`PromptComposer.tsx:215`), `SkillsPicker.tsx:13`
- **Account stacks:** `harness-mirror.ts`. A `claude` command that writes config runs outside its per-account lock
- **Claude's files these actions write (by `claude`, never by Agetor):** `<config>/.claude.json`, `settings.json`, `plugins/`, the repository's `.mcp.json` and `.claude/settings*.json`, the system keychain
- **Existing data to migrate:** none
- **Tests and fixtures:** the Claude stub needs stateful MCP and plugin answers, plus fake `claude mcp` and `claude plugin` subcommands. New real-host tests go in `EXCLUSIVE_FILES` (`scripts/test-ci.ts`)
- **Docs:** `harness-claude-code.md`, `agent-host.md`, `security.md`, `prompt-composer.md`, `run-panel.md`, `testing-seams.md`, `harness-stacks.md`, the CLAUDE.md topic map if a new doc is added, and the README. Its "Non-invasive" line needs a wording check, and its claim that `/` completes MCP servers and plugins is wrong today: only the picker lists them
- **Orphaned by the change:** nothing found
- **Related defect found by reading, not reproduced:** discovery looks up local-scope servers under the worktree path, while Claude stores them under the source repository, so worktree tasks would not list them

## 6. Runnability

- **Start:** `bun install`, then `bun run dev:hmr` (data in `~/.agetor-dev`)
- **Gate:** `bun run check` (typecheck, `lint:async`, `bun test`)
- **One test file:** `bun test src/bun/host/claude-sdk-mode.test.ts`. Inside a session launched by Agetor, unset the `CLAUDE*` variables first
- **E2E:** Playwright, `bun node_modules/@playwright/test/cli.js test e2e/<spec>`. `backendEnv: { AGETOR_E2E_AGENT_HOST: "1" }` runs a real host on the Claude stub. Closest specs: `cursor-fx-skill-discovery`, `fx-harness-settings`, `claude-trust`
- **Spike scripts:** `/tmp/agt-spike` on the machine that ran them, not in the repository. `s1/status.ts` prints one account's live status

## 7. Risks and blast radius

- **The duplicate fix needs the connector's name before launch.** Names are only known after a session starts. Options: remember them per account from the last session's status, or ask a promptless session first. A first launch on an account with nothing remembered needs its own answer.
- **The upstream bug may be fixed at any time.** The workaround must do no harm then. It does none by design, because it hides the same connector the terminal hides.
- **Sign-in on a session about to be released** would lose the callback. Hold the release while a sign-in is open, or use a separate promptless session.
- **Plugins run code as the user.** Installing must be an explicit action in the app, never reachable with the CLI token.
- **Reloading plugins during a turn** changes the tool list and can drop the prompt cache. `reloadPlugins` has `refuseIfBusy` and `holdOnCacheImpact` for this.
- **Two windows or tasks changing the same config** both go through `claude`, so use one operation at a time per account.
- **Rollback:** the host command is additive, and no migration is needed unless connector names are stored in a table.
