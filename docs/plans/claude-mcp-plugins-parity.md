# Plan — Manage Claude's MCP servers, connectors, plugins, skills, permissions, hooks and account from Agetor

| Field | Value |
| --- | --- |
| Date | 2026-12-16 |
| Source | the task text; `docs/plans/claude-mcp-plugins-parity-investigation.md`; the owner's grill record (kept out of git, cited below as `owner (grill) D<n>`) |
| Flags | none |
| Gates | grilled (33 owner decisions); self-checked by two independent readers (§10); four planner decisions on a trust boundary are unratified (§8, U1–U4); approved by the owner handing the plan over for execution ("apply all changes with no follow ups"); U1–U4 were not ruled on one by one and are built as written; later changes by the executor are in §11 and are unratified |
| Status | built, with eight review fix rounds after it (§11.5 to §11.11, and §11.13) and `main` merged in twice (`12ad5f07`, `432182aa`); what differs from the plan is in §11 (executor changes E1 to E39, and U1 to U4 of §8 as written: none of them approved by the owner yet). The subsystem's contract is now `docs/architecture/claude-extensions.md`. Not done: the live checks L1 to L7 (§5). Not measured: LF13 and F26. The Windows paths have not been run on Windows |
| Working files | The owner's grill record, the reviews (`code-review*.md`), their finding maps (`fix-map*.md`, `findings.md`) and the red test output (`red-*/`) were kept beside this plan on the author's machine and are left out of git on purpose. What a reader needs from them is repeated in §11; a name of one of those files below is a record of where a row came from, not a link |
| Branch | `fix/agetor-configure-mcp-plugins-connectors` (the pipeline's own branch, at `main` 42aaa33e, with PR #342's head `4888bd2a` merged in; owner (grill) D22; `main` 12ad5f07 merged on 2026-12-18, O8; `main` 432182aa merged in fix round 4) |
| Base SHA | `df11fbb9` |

Every `file:line` below was read at `10a894b8` (PR #342's head). Client, ticket and account names are left out on purpose: "plugin X" is a marketplace plugin with an HTTP MCP server and "connector X" is the claude.ai connector for the same service.

## 1. Objective & success criteria

Claude tasks now run through the Agent SDK, where Claude switches its own `/mcp`, `/plugin`, `/skills`, `/permissions`, `/hooks`, `/status` and `/login` panels off. A user whose MCP server needs a sign-in, or is missing, has nowhere to fix it. This change gives Agetor one manager window that does what those panels do, opened from a task and from Settings → Harnesses, plus the same actions in the CLI. It also fixes two defects found on the way: a working plugin server is dropped when a claude.ai connector has the same address, and a repository's unapproved `.mcp.json` servers start without being asked for.

| # | Criterion | Production path that produces it | Test that drives that path |
| --- | --- | --- | --- |
| C1 | In a Claude task the user sees every MCP server's live status and can sign in, sign out, reconnect, switch on or off, read details and remove, with no terminal | RunPanel header button or a typed `/mcp` → `ClaudeExtDialog` → `GET/POST /claude-ext/servers…?task=` → `claude-ext/servers.ts` → `claude-ext/session.ts` → host `request` → `host/claude-ext-ops.ts` → SDK control call | I1, E1 |
| C2 | The same per account from Settings → Harnesses with no task running | `HarnessAccountRow` button → `ClaudeExtDialog` → the same routes with `?harness=` → `session.ts` → an `ext-session` child of the host binary | I3, E2 |
| C3 | Typing `/mcp`, `/plugin`, `/skills`, `/permissions`, `/hooks`, `/status` or `/login` in a Claude task opens the manager at that tab and sends nothing to Claude | `RunPanel` send path → `managerSlashTarget` (`src/shared/claude-ext.ts`) → `openClaudeExt` (store) | E3 |
| C4 | A plugin's server wins over a claude.ai connector with the same address, on every launch; the connector is listed as hidden with the reason | `spawnClaudeOnHost` → `claudeExtLaunchHold` → `ClaudeLaunch.settings.deniedMcpServers` → `buildSdkOptions`; listing through `servers.list` + the stored census | I2, live L2 |
| C5 | A `.mcp.json` server the user has not approved does not start; the task starts anyway and shows a notice; approving connects it; a changed definition asks again | `claudeExtLaunchHold` → `settings.disabledMcpjsonServers`; `POST /claude-ext/project-servers/:name/approve` → `approvals.ts` `reconcileSession` → host op `dynamic-add` | I2, E1 |
| C6 | The user can add a server from a form, pasted JSON or a pasted `claude mcp add` line, edit one, and add a claude.ai connector; a secret never appears in a process's arguments or a log | `POST/PUT /claude-ext/servers` → `servers.ts` → `claude-cli.ts` (`claude mcp add-json <name> -`, definition on stdin) | I3 |
| C7 | Plugins: browse, search, install (showing source, contents and any install command first), update, on/off, uninstall, options; marketplaces: add, remove, update | `/claude-ext/plugins…`, `/claude-ext/marketplaces…` → `plugins.ts` → `claude plugin … --json` | I3, E2 |
| C8 | Skills: list with source, reload, on / off / shown to me only, open the file or folder, create, add from a folder or a Git address after showing its files | `/claude-ext/skills…` → `skills.ts` → host op `skills` / `settings-edit.ts` / file copy | I3, E2 |
| C9 | Permissions: allow, ask and deny rules and extra folders, each with the file it comes from; add and remove | `/claude-ext/rules…`, `/claude-ext/folders…` → `rules.ts` → `settings-edit.ts` | U (settings-edit), I3, E2 |
| C10 | Hooks: view, add, edit, delete | `/claude-ext/hooks…` → `hooks.ts` → `settings-edit.ts` | U, I3, E2 |
| C11 | Account: the status screen and a sign-in that needs no terminal, with a terminal on the right account as the fallback | `/claude-ext/account…` → `account.ts` → host ops `info`, `login-start`, `login-code`, `login-wait` | I3, E2, live L4 |
| C12 | A change reaches the account's other running sessions (idle ones now, busy ones when their turn ends) and the other accounts of a stack | `propagate.ts` `afterChange` → `session.call` on every live session of the account; `withAccountWrite` → `mirrorStack` | I4 |
| C13 | The CLI can do everything the app can, asking before an install or an add unless `--yes` | `agetor claude …` → `AgetorClient` → the same routes | I5 |
| C14 | A task warns only when a server that connected before on that account now fails or needs a sign-in; everything else is a count on the manager's button; a "Restart session" button exists and is never automatic | driver `sessionIdle` hook → `notices.ts` → `claude_ext_changed` app event (`broadcastAppEvent`) → `claude-ext-store` → `ClaudeExtNotice` | U (notices), E1 |
| C15 | A session started by an older build, or a `claude` too old for a call, gets a clear message instead of a hang | `HostUnsupportedError` on `request` → `ext-unsupported` ("Restart session"); per-op feature detection in `claude-ext-ops.ts` → `ext-cli-too-old` | U, I1 |

## 2. Context & constraints

### 2.1 How it works today (anchors at `10a894b8`)

- **No host command returns data.** Core → host frames are `hello` and `cmd`; host → core are `ready`, `ack`, `record`, `error` (`src/bun/host/protocol.ts:244-254`). `HOST_COMMAND_TYPES` holds nine types (`protocol.ts:212-222`, pinned by `protocol.test.ts:34-39`). `HostModeHandle.command` returns no data (`void | Promise<void>`, `host/mode.ts:21-39`). The server acks before the command runs and runs commands on one serial chain (`host/socket-server.ts:260-288`, `:202-206`); the Claude mode never awaits the SDK on that chain (`host/claude-sdk-mode.ts:777-782`, the `control()` pattern at `:843-857`).
- **An older host** answers an unknown command type with `error {id, "unknown command type …"}` (`socket-server.ts:265-266`), which the client turns into `HostCommandError` (`host/client.ts:490-496`). An unknown top-level `t` gets an `error` with no id, which the client only warns about (`client.ts:496`). `HOST_PROTOCOL` is 1 and old hosts accept only 1 (`protocol.ts:10-14`, `socket-server.ts:211`).
- **A reply can be lost.** The client re-sends only un-acked commands after a reconnect (`client.ts:474`); the host acks a repeated id without running it (`socket-server.ts:268-270`); a second non-probe connection replaces the driver's (`socket-server.ts:235-245`).
- **The claude-sdk host log is not redacted** (`capPayload` only truncates, `claude-sdk-mode.ts:90-103`), every record is replayed to every core, and a record is at most 90 MB.
- **Launch.** `buildClaudeLaunch` (`src/bun/claude-sdk-options.ts:234-298`) builds `ClaudeLaunch` (`protocol.ts:108-139`); its `settings` is `{fastMode?, env?}` and `buildSdkOptions` copies only those (`claude-sdk-mode.ts:199-228`). `settingSources` is always user, project and local. The pipeline step's MCP server rides `extraArgs["mcp-config"]` (`claude-sdk-options.ts:248-254`); the SDK `mcpServers` and `plugins` options are unused. Every Claude launch goes through `spawnAgent` → `spawnClaudeOnHost` (`src/bun/agents.ts:4523`, called at `:4778`; the fake driver returns before it, `:4727`) → `spawnClaudeSdk` (`claude-sdk-driver.ts:1997`). Five paths reach it: a first start, a follow-up after an idle release (a resumed session), a stack swap continuation, the launch after `dropSession`, and the boot relaunch of a message a host never took. Each launch also runs `hook-installer.ts`'s `repairClaudeSettings`, which rewrites `<cwd>/.claude/settings.local.json` (`:66-79`, `:296`).
- **The core never loads the Agent SDK.** `src/bun/usage-sources.test.ts:248-250` fails any value import of it outside `src/bun/host/`. Claude data with no task is read by a short child of the host binary: `usage/claude-usage.ts:94-128` runs `resolveHostCommand({args: ["usage", …]})` (`host/entry.ts:74`) and `hostMain` dispatches on `argv[0] === "usage"` (`host/main.ts:490-495`). That child passes `strictMcpConfig: true` and spawns through a private `spawnThroughCore` (`host/claude-usage.ts:101`, `:179`); its neutral folder is a private `probeCwd()` (`usage/claude-usage.ts:70`, a second copy in `model-discovery.ts:450`).
- **A claude-sdk host with no task is force-stopped at boot** (`orchestrator.ts:17852-17878`), so an account-level session cannot be a host.
- **Sessions.** One `SdkSession` per task (`claude-sdk-driver.ts:255`). Idle sessions are released by `reviewIdleSessionsOnce` (`:353-368`) through `isIdle()` (`:686-691`); `SdkDriverHooks` (`:88-116`) has no "turn ended" hook. An MCP request that arrives with no open run is parked and shows no card (`:1274-1309`). Ending a live session and resuming on the next message already exists as the private `dropSession` (`orchestrator.ts:15883`): it stops the host, and what the dropped session had queued and not read is gone with it (`:6206`). Hosts of a task are ended by `endHostsOfTask` (`:15865`).
- **Discovery** (`listAgentCapabilities`, `src/bun/commands.ts:1231`; route at `server.ts:6564-6624`) reads config files only. It looks for local-scope servers under `git rev-parse --show-toplevel`, which for a worktree is the worktree path (`commands.ts:557`, `:1124-1126`), while Claude stores them under the source repository. `resolveTrustKey` (`src/bun/claude-trust.ts:263`) already maps a worktree to its main checkout in a child process.
- **Nothing intercepts a slash command**, in the webview or the core (`docs/architecture/harness-claude-code.md:65`). The send path is `send`/`sendNow` (`RunPanel.tsx:3800-3894`) and the Enter handler (`:5669-5693`), which stashes the text in the backlog when the task cannot send.
- **Webview.** `Dialog` does not portal and there is no Tabs primitive (`src/mainview/components/ui/`). `SettingsDialog` is the layout to match (`max-w-4xl max-h-[85vh]`, a `w-44` nav; `SettingsDialog.tsx:805-867`). Dialogs opened from anywhere are owned by `App.tsx` state (`:2068-2120`). `useAgentCapabilities` has no refresh (`PromptComposer.tsx:215-253`). The MCP link card shows its URL as plain text in a `<pre>` (`RunPanel.tsx:10383-10418`; built by `buildLinkCard`, `src/bun/claude-cards.ts:109-120`).
- **App events** are sent with `broadcastAppEvent` (`src/bun/quit-guard.ts:46`; the `AppEvent` union is at `src/shared/types.ts:7350`). `publishGlobalEvent` is the other channel, which the phone's gateway also reads.
- **Stacks.** The mirror copies `skills`, `commands`, `agents` and the plugin folders, and merges `settings.json` (`env`, `mcpServers`, `enabledPlugins`, `extraKnownMarketplaces` per name; `hooks` and `permissions` whole in full mode, skipped in safe mode) and `.claude.json` (`mcpServers`, `enabledPlugins`, `projects.<path>.mcpServers`) (`src/shared/harness-mirror.ts:575-628`, `src/bun/harness-mirror.ts:2346`, `:2460`, `:2511`). Its lock `serializeForDestination` (`harness-mirror.ts:357`) is private and is taken per **destination** account only. A stack's mode is `stack.mirrorMode`, `full` or `safe` (`src/shared/types.ts:453`); safe mode skips `SAFE_MODE_EXCLUDED_SETTINGS_KEYS` (`src/shared/harness-mirror.ts:384`).
- **Files.** Account files are read with `readAccountFileText` / `readTextNoFollow` (`src/bun/no-follow.ts:96-115`) and written with `atomicWriteFile` (`src/bun/harness-file-transfer.ts:434`). Files inside a task folder go through `readTaskDirFile(path, maxBytes)` and `writeTaskDirFileAtomic` (`src/bun/task-dir-fs.ts:430`, `:520`). Both run in a disclaimed child, accept any path (they have no containment check), write only text, and there is no helper that lists or copies a folder. `readAccountFileText` follows a symbolic link unless the disclaim switch is on (`no-follow.ts:116`), and `atomicWriteFile` replaces a link instead of writing through it (`harness-file-transfer.ts:428`).
- **The Claude stub** (`src/bun/fixtures/claude/claude-stub.ts`, 1034 lines) has no subcommands: anything but `--version` or a stream-json session exits 2 (`:137-174`). It answers `mcp_status`, `reload_plugins`, `reload_skills`, `list_permission_rules`, `update_settings` and `apply_flag_settings` with `{}` and rejects every other MCP, hooks, skills, status and sign-in request (`:847-866`, `:940-941`). Its state is in memory, per process.

### 2.2 Facts about Claude (each is walked through §3 in §10)

Measured on `claude` 2.1.348 with `@anthropic-ai/claude-agent-sdk` 0.3.337, macOS arm64, temporary `CLAUDE_CONFIG_DIR`, no prompt sent to a model. "inv" = the investigation, "grill" = measured during the grill, "plan" = measured while writing this plan (scripts were under `/tmp`, not in the repository).

| # | Fact | Source |
| --- | --- | --- |
| F1 | When a plugin server and a claude.ai connector share an address, an SDK session keeps the connector and drops the plugin server; the terminal does the opposite. `settings: {deniedMcpServers: [{serverName: "<connector name>"}]}` at launch makes the plugin connect and leaves the other connectors alone. It cannot be applied to a running session | inv S1–S4 |
| F2 | `deniedMcpServers` passed at launch adds to the user's own list | grill |
| F3 | Under the SDK every `.mcp.json` server starts, approved or not. `enabledMcpjsonServers` and `enableAllProjectMcpServers: false` at launch do **not** act as an allow-list | inv, plan |
| F4 | `settings: {disabledMcpjsonServers: [name]}` at launch keeps that server from starting. It is then absent from `mcpServerStatus()`, not listed as disabled | grill, plan |
| F5 | A server held at launch cannot be brought back on that session by `toggleMcpServer`, `reconnectMcpServer` (both: "Server not found"), `applyFlagSettings` or `reloadPlugins` | plan |
| F6 | `setMcpServers({name: definition})` connects it at once, with scope `dynamic`. Each call replaces the set earlier calls made. It leaves `--mcp-config` servers alone (they also report scope `dynamic`) and its servers survive `reloadPlugins` | plan |
| F7 | Claude reads `.mcp.json` from the working folder **and from every parent folder**, also outside a git repository | plan |
| F8 | On a running session, `applyFlagSettings({disabledMcpjsonServers: [name]})` followed by `reloadPlugins()` keeps a server newly added to `.mcp.json` from starting. Without it, `reloadPlugins()` starts it. The same pair does not disconnect a server that is already connected | plan |
| F9 | A connected `.mcp.json` server whose definition changes keeps running the old one through `reloadPlugins()`; `reconnectMcpServer(name)` starts the new one | plan |
| F10 | `mcpServerStatus`, `toggleMcpServer` and `reconnectMcpServer` answer while a turn is running. `reloadPlugins({refuseIfBusy: true})` is refused then (`errorCode` `reload_plugins_busy`); `reloadPlugins({holdOnCacheImpact: true})` applies nothing and answers `held: true` with `cache_impact` when the reload would change the tool list under a cached conversation | grill; `sdk.d.ts:3509-3537` |
| F11 | A server added or removed with `claude mcp …` reaches a running session only after `reloadPlugins()` | plan |
| F12 | A sign-in or an on/off change made in one session does not reach another until that one calls `reconnectMcpServer` / `toggleMcpServer` | inv S9 |
| F13 | On/off is stored in `.claude.json` under the source repository's real path (`projects.<repo>.disabledMcpServers`), also when made from a worktree and also for a `dynamic` server. A local-scope `claude mcp add` from a worktree is stored under the same key | grill, plan |
| F14 | `mcpAuthenticate(name)` returns `{authUrl, callbackExpected, requiresUserAction, …}` in about 0.5 s; Claude runs its own localhost callback and the server goes `needs-auth` → `connected` with no restart. `mcpSubmitOAuthCallbackUrl` then `reconnectMcpServer` also works; `mcpClearAuth` signs out. On a server that is off it fails ("enable it … before authenticating"); on a stdio server it fails clearly. For a claude.ai connector the address is on claude.ai with `callbackExpected: false`; the step after it is unproven | inv S5, S7; grill |
| F15 | These methods exist in `sdk.mjs` but not in `sdk.d.ts`: `mcpAuthenticate`, `mcpSubmitOAuthCallbackUrl`, `mcpClearAuth`, `getHooksListing`, `listPermissionRules`, `getSkillsDialog`, `getStatus`, `claudeAuthenticate`, `claudeOAuthCallback`, `claudeOAuthWaitForCompletion`. A `claude` that does not know a request answers "Unsupported control request subtype" | inv, plan |
| F16 | `listPermissionRules()` → `{state: {rules: [{behavior, source, rule, description?, editability}], workspaceDirectories, originalCwd, managedOnly, fileReach}}`. A folder added in user settings was reported with source `localSettings`, so the source of a folder is read from the files, not from this call | plan |
| F17 | `getHooksListing()` → `{events, hooks: [{event, matcher, source, sourceLabel, type, displayText, commandText, editable: {matcher, config}}], eventCatalog: [{name, summary, supportsMatcher}]}`. `getSkillsDialog()` → `{skills: [{name, display_name, description, source, tokens, state, advertised}]}`, `state` being `on`, `off`, `user-invocable-only` or `name-only`. `getStatus()` → `{sections: [{title, rows: [{label, value}]}]}`. `claudeAuthenticate(true)` → a manual and an automatic sign-in address | grill, plan |
| F18 | `updateSettings` refuses `permissions`, `hooks` and `skillOverrides`, and no `claude` command writes them | grill |
| F19 | A running session picks up an edit to `permissions`, `hooks` and `skillOverrides` in a settings file within 2.5 s, with no call | plan |
| F20 | In a git worktree Claude reads `.claude/settings.local.json` from the worktree **and** from the main checkout | plan |
| F21 | `claude mcp add-json <name> - --scope <s>` reads the definition from stdin. `claude plugin configure <id> --values-stdin --json` reads option values from stdin. `claude mcp add --client-secret` reads `MCP_CLIENT_SECRET` from the environment | plan (`--help` and a run) |
| F22 | Every `claude plugin` and `claude plugin marketplace` command has `--json` and prints `{command, outcome: "ok" \| "failed", message, …}`; a failed install printed `outcome: "failed"` with `failureCode`. `plugin list --json --available` → `{installed: [{id, version, scope, enabled, hasUserConfig, …}], available: [{pluginId, name, …}]}`. `plugin configure --json` → `{schema, inputs, configured, unconfigured}`. `plugin details` has no `--json` | plan |
| F23 | A plugin installed by running a command, or whose archive needs a `headersHelper`, is refused without a terminal unless `-y`, or `--accept-command <sha256>` naming the `shownCommand.sha256` a previous `--json` run reported | `claude plugin install --help`; not run |
| F24 | `claude mcp list` over-reports "Connected" and has no `--json`; `claude mcp get` starts the server to check it; `claude mcp login` needs a terminal | inv |
| F25 | A session with no prompt, hooks off and `persistSession: false` starts in 0.3 to 2.7 s and answers every call above | inv, plan |
| F26 | A connector's status row has `config: {type: "claudeai-proxy", url, id}` (`sdk.d.ts:1315`). Whether that `url` equals the plugin server's address is **not measured** | plan |
| F27 | `--strict-mcp-config` (the SDK option `strictMcpConfig: true`, or the same flag through `extraArgs`) starts **no** MCP server under the SDK with user, project and local settings loaded: none from `.mcp.json` in the folder or a parent, none of the user's own. By the flag's help text a `--mcp-config` server still starts; that pair was not run here | plan |
| F28 | The launch hold beats a repository that enables its own servers: with `enableAllProjectMcpServers: true` and `enabledMcpjsonServers` in the repository's `.claude/settings.json` and `settings.local.json`, `settings.disabledMcpjsonServers` at launch still kept every listed server from starting | plan |
| F29 | `setMcpServers` does **not** expand `${VAR}` in `env` or `args`: the server's process received the literal text. The call also waits up to 30 s for the server to connect before it answers (`CONNECT_TIMEOUT`) | plan |
| F30 | `claude mcp add-json <name> -` is refused when the environment marks a Claude Code session ("Reading the JSON from stdin is refused inside a Claude Code session"). With the inherited `CLAUDE*` variables removed (keeping `CLAUDE_CONFIG_DIR`) it works | plan |
| F31 | `add-json` for a name that already exists is refused ("already exists", exit 1). `add-json --client-secret` with `MCP_CLIENT_SECRET` set is accepted, and the secret is not written to `.claude.json` | plan |

### 2.3 Repository rules that bear on this change

| Rule | Where |
| --- | --- |
| Every route and method needs a `ROUTE_POLICY` entry; the test reads route keys from `server.ts`'s text, so each key must be written there | `CLAUDE.md` "Security and process boundaries"; `src/bun/route-policy.test.ts:28`, `:126-140` |
| No route segment may end in `permission(s)`; `pair`, `device`, `remote` segments are banned | `route-policy.test.ts:481-541` |
| An `app+cli` handler that reads `path`, `paths`, `dir`, `workdir`, `cwd`, `dest`, `home` or `bin` declares `pathParams`; a route that writes into an account's folder calls `gateStackMemberRoots` | `route-policy.test.ts:724-776`; `server.ts:1825-1848` |
| Every `AgetorClient` call must hit an `app+cli` route | `route-policy.test.ts:635-659` |
| Every spawn goes through `coreSpawn` with `env: childEnv(…)`; tests never reach a real `claude` | `src/bun/core-spawn-allowlist.test.ts`; `core-spawn.ts:183` |
| Only `src/bun/host/` may import the Agent SDK; only `host/main.ts` may lazy-import, and only a local file; the host reads `AGETOR_*` only in `host-config.ts`, never calls `fetch`, never imports database or API code | `usage-sources.test.ts:248`; `host/host-static.test.ts:28-89` |
| The identifiers `access_token`, `refresh_token`, `claudeAiOauth`, any identifier containing `sessionKey` (the pattern has no word boundary) and the string `claude.ai/api` fail a test in any file under `src`, `scripts` and `native`, tests and fixtures included. A `claude.ai/settings/connectors` link is allowed | `usage-sources.test.ts:41`, `:87-143` |
| No clock ends work an agent is doing; the driver's timers must equal the pinned `DRIVER_TIMERS` list; host timers stay under 1 h | `src/bun/no-time-limits.test.ts:141-156` |
| Production code imports `db-async.ts`; a multi-statement write is a named op; a migration is appended, never edited | `CLAUDE.md` "Data"; `src/bun/db-import-guard.test.ts` |
| The core never reads, stats, writes or `realpath`s inside a task folder in its own process; account files are read no-follow and written atomically at 0600 | `docs/architecture/security.md:63`, `:68`, `:196`; `src/bun/task-dir-realpath-guard.test.ts` |
| No Claude launch without trust. It is a gate, not a convention: the only code that decides trust is `claude-trust.ts`, and a test pins the paths that reach it | `claude-trust.ts:413`; `docs/architecture/security.md:413-421`; `src/bun/claude-trust-launch-paths.test.ts` |
| A stack in safe mode never receives the first account's `hooks` and `permissions`; a backup's own value survives | `docs/architecture/harness-stacks.md:691-696`; `src/shared/harness-mirror.ts:381-384` |
| Delete and archive stop the task's processes before the worktree is removed | `docs/architecture/task-lifecycle.md` |
| A host file never calls `.kill(`; it ends its own child with `killOwnChild` | `host/host-static.test.ts:82` |
| Four tests pin the full list of migrations | `db-repositories.test.ts:74`, `:96`; `db-task-prs.test.ts:101`; `task-revs-triggers.test.ts:161` |
| A long-held request starves the webview's streams: about six connections per host, two or three of them streams | `docs/architecture/run-panel.md:12`; `docs/architecture/core-responsiveness.md:122` |
| Agetor adds no text of its own to a message | `CLAUDE.md:109`; `docs/architecture/pasted-content.md` |
| No new event stream in the webview; forward through `App.tsx` into a module store. `RunPanel` is one instance: per-task state needs a reset line, keyed children carry their component's name. A `fixed` overlay portals to `document.body`. A popover in a dialog carries `data-popover-open` only while open | `CLAUDE.md` "Runtime", "Webview"; `docs/architecture/run-panel.md`; `docs/architecture/prompt-composer.md:18-25` |
| Status colours are the semantic tokens; small sizes are `text-2xs` / `text-3xs`; every control has `Field` + `FieldLabel htmlFor`; run-panel header buttons are icon-only | `CLAUDE.md` "UI conventions"; `e2e/run-panel-header.spec.ts` |
| Every `Input`, `Textarea` and `SearchInput` has `dictate` or an entry in the exclusion list | `src/mainview/dictation-fields.test.ts` |
| CLI text from stored or third-party data goes through `escapeControlChars` / `escapeFreeText`; every dispatched command has a `USAGE` block | `src/shared/terminal-text.ts:226-241`; `src/cli/usage.test.ts:7` |
| A test that drives a real host is in `EXCLUSIVE_FILES`, pins `HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `AGETOR_DATA_DIR`, and fits three times inside its limit | `scripts/test-ci.ts:153-230`; `scripts/test-ci.test.ts:124-146` |
| A test-only environment variable read by production code uses the inline release guard and is listed in `RELEASE_FORBIDDEN_STRINGS` | `src/shared/build-flags.ts:10-37`; `scripts/verify-release.ts:269-275` |
| Real ticket, client or account names never enter a committed file; fixtures are synthetic | owner's standing rule |
| `bun test src/bun/host/` also runs on Windows | `package.json:38` (`test:win`) |

### 2.4 Runtime and trust shape

- One core per data folder; one detached host per Claude task that outlives the core. A host started by an older build can be alive after an update.
- Callers: the app (master token), the CLI and therefore any agent (CLI token, readable by every program running as the user), a paired phone (never reaches these routes), a pipeline step (never reaches them).
- **The owner decided twice that the CLI may do everything**, approving a repository's servers and changing permission rules included, knowing an agent can then do both by itself (owner (grill) D18). So the approval step protects against a repository's own content starting programs at launch; it is not a wall against an agent that already runs commands as the user. `docs/architecture/security.md` must say this in those words.
- Everything Claude stores (`.claude.json`, `settings.json`, `.mcp.json`, plugin folders) is writable by any agent. Server names, plugin names, hook commands and marketplace text are untrusted when shown or printed.

## 3. Approach & key decisions

### 3.1 Shape

```
webview  components/claude-ext/*  ── lib/claude-ext-store.ts ── lib/api.ts ─┐
CLI      src/cli/commands/claude-ext.ts ── AgetorClient ────────────────────┤
                                                                            ▼
core     server.ts (route keys, thin delegates) → src/bun/claude-ext/routes.ts
           servers.ts  plugins.ts  skills.ts  rules.ts  hooks.ts  account.ts      (one file per tab)
           session.ts        who answers: the task's live host, or an ext-session child
           claude-cli.ts     runs `claude mcp …` / `claude plugin …` for one account
           settings-edit.ts  the only writer of Claude's settings files
           approvals.ts  launch-hold.ts  census.ts     what may start at launch
           propagate.ts  notices.ts  account-write.ts  other sessions, stacks, notices
host     host/claude-ext-ops.ts   the only place that calls the SDK's control methods
           used by host/claude-sdk-mode.ts (live session, over the new request/reply)
           and by host/claude-ext-session.ts (a child of the host binary, JSON lines on stdio)
```

### 3.2 Decisions

"E" = rests on a measured fact (§2.2) or code read; "R" = reasoning.

| # | Decision | Why | Basis | Rejected |
| --- | --- | --- | --- | --- |
| K1 | One manager window, six tabs, opened from a task and from Settings → Harnesses; slash commands open it | owner (grill) D1–D4 | owner | A message only for `/hooks`, `/permissions`, `/status`, `/login` (the owner overrode it) |
| K2 | A new host command type `request` and a new host frame `reply`, outside the serial command chain, never logged, never acked, never remembered in `seen` | A command type an old host does not know comes back as `error` with the id, which is a clean "restart this session"; a new top-level frame would hang. Replies carry addresses and option names, and the log is unredacted and replayed. `seen` would grow with every poll | E (§2.1) | Raising `HOST_PROTOCOL` (old hosts would refuse new cores); writing the answer as a log record (secrets on disk, replayed for ever) |
| K3 | The SDK's control methods are called in one module, `host/claude-ext-ops.ts`, used by both the live session and the task-less child | One table to feature-detect, redact and fake; the core may not import the SDK | E | Speaking the stream-json control protocol by hand from the core (a second copy of every request shape) |
| K4 | An account with no running task is served by an `ext-session` child of the host binary: a promptless SDK session with hooks off and `persistSession: false`, driven over stdin/stdout, started on demand and closed two minutes after its last request | F25; the `usage` child is the precedent; a task-less claude-sdk host is force-stopped at boot | E | A long-lived task-less host (boot deletes it; the lifecycle matrix would need a new row everywhere) |
| K5 | Unapproved project servers are held with `settings.disabledMcpjsonServers` at launch, computed from every `.mcp.json` on the path from the working folder to `/` | F3, F4, F7: the name deny-list is the only hold that works, and parents count. It also beats a repository's own enable list (F28) | E | `enabledMcpjsonServers` as an allow-list (does not hold, F3); passing approved servers through the SDK `mcpServers` option (would bypass Claude's own `${VAR}` expansion and scope labels) |
| K6 | Approving on a running session connects the server with `setMcpServers`, using the exact definition that was approved; the host keeps the set, because each call replaces it (F6). From the next launch it loads normally. A definition that uses `${…}` loads from the next session only (F29) | F5, F6. It also makes the approval bind to the definition by construction (owner (grill) D8) | E | Waiting for a restart (owner (grill) D6 says approving connects it) |
| K7 | When a `.mcp.json` on the path cannot be read, or `claude` is older than the version the hold was measured on and something would be held, the session starts with `--strict-mcp-config`: no MCP servers except a pipeline step's own, and a notice with "Restart session" | The hold needs names. Starting everything would break owner (grill) D6; refusing to start would break "nothing blocks". This is the narrowest safe third option | E (F27) + R | Start as today (fail open); refuse the start |
| K8 | Agetor keeps its own approval record keyed by repository and server name, holding a fingerprint of the definition. Claude's own approvals are honoured only from files a repository cannot ship (see §3.7) and are bound to the definition present when first seen | owner (grill) D7, D8; a repository could otherwise approve itself with its own settings file | R | Trusting `enableAllProjectMcpServers` from the repository's own `.claude/settings.json` |
| K9 | An approval made in Agetor is not written into Claude's files, so the terminal still asks on its own | Claude has no command for it, and owner (grill) D14 limits Agetor's direct edits to permission rules, skill switches and hooks | R | Editing `.claude.json` |
| K10 | The duplicate connector is found by a "census": a promptless session with no deny-list, compared with the plugin servers on disk (§3.8). It runs before the first launch of an account with nothing remembered, after a plugin or connector change, and on request. Every live session's status adds to it, which also covers plugins enabled for one repository only | owner (grill) D5, D30; F1 | E for the fix; the name match rests on F26, **not measured** | Turning the connector off (reported to leave neither copy); dropping every connector |
| K11 | Everything that has a `claude` command goes through it. A definition, option value or client secret travels on stdin or in the child's environment, never in its arguments | owner (grill) D14; F21 | E | `claude mcp add --header …` (visible in the process list) |
| K12 | Permission rules, extra folders, skill switches and hooks are written by `settings-edit.ts`: typed edits only, strict parse, compare-and-swap, backup, atomic write, one change at a time per account. "Only me, this repository" writes the **main checkout's** `.claude/settings.local.json` | owner (grill) D14; F18, F19, F20: a worktree's own local file is lost with the worktree | E | The worktree's `settings.local.json` |
| K13 | Changes reach other sessions level-triggered: each change marks the account's sessions stale, and a session catches up when it is idle. A reload that would cost a cached conversation is held and asked about in every session, not only the one in front of the user. An approved server joins another session's existing conversation only after the same question | owner (grill) D16, D31; F10, F11, F12. A queue of edge events would be lost on a core restart | E + R | Reloading mid-turn; reloading other sessions silently at a cost |
| K14 | On a stack, config changes are made on the first account and mirrored; sign-ins stay per account. The mirror learns `skillOverrides` and the per-repository on/off lists. A stack in safe mode keeps rules and hooks on the first account, as that mode promises | owner (grill) D17 | owner | Editing a backup (the next mirror overwrites it) |
| K15 | Every changing route is `app+cli` with no `remote` policy; reads return no header or environment values | owner (grill) D18, D33 | owner | App-only changes (the brief's recommendation, overridden) |
| K16 | Slash interception is in the webview only. `/reload-plugins` is added to the intercepted set and runs Agetor's guarded reload | owner (grill) D3, D33 (the phone keeps sending text). F8: a plain `/reload-plugins` would start a project server added since launch without asking. **This one command is the planner's addition; see §8** | E | Server-side interception (would change the phone's and the CLI's `send`) |
| K17 | "Restart session" ends the task's Claude process and lets the next message resume the conversation on a new one, using the existing `dropSession` | owner (grill) D29; the path already exists for account moves | E | A new stop-and-relaunch path |
| K18 | No task-level history rows for notices: the notice is current state, served by `GET /claude-ext/overview` and refreshed by one app event | A sentinel in the transcript cannot be withdrawn when the server is fixed | R | `status` run events (the `claude-sign-in:` precedent) |
| K19 | One pull request. The wave checkpoint commits are the review units | owner (grill) D23. The change is far larger than one comfortable review, so the commits are cut to be read one at a time | owner | A stack of pull requests |

### 3.3 Host request and reply (pinned)

```ts
// host/protocol.ts
HOST_COMMAND_TYPES += "request"                      // ten types; protocol.test.ts pins the list
type HostRequestCommand = { id: string; type: "request"; op: ClaudeExtOp; args?: unknown };
type HostMessage |= { t: "reply"; id: string; ok: true; data: unknown }
                  | { t: "reply"; id: string; ok: false; code: ClaudeExtOpError; message: string };
type ClaudeExtOpError = "unsupported" | "busy" | "no-session" | "invalid" | "failed";
// host/mode.ts
interface HostModeHandle { request?(op: ClaudeExtOp, args: unknown): Promise<unknown> }   // throws ExtOpError
// host/client.ts
class HostClient { request(op: ClaudeExtOp, args: unknown, opts: { timeoutMs: number }): Promise<unknown> }
```

Rules, in the order the server applies them (`socket-server.ts` `onCmd`):

1. A `request` with a bad id gets `error` with no id, as today.
2. It is **not** appended to the log, **not** added to `seen`, **not** acked, and **not** put on `commandChain`.
3. `main.ts` calls `mode.request(op, args)`; a mode without `request` (`acp`, `oneshot`, `server`) answers `reply {ok: false, code: "unsupported"}`.
4. The reply goes to whichever connection is active when the answer is ready; with none, it is dropped.
5. Client: `request` picks a fresh id, resolves on `reply`, rejects with `HostUnsupportedError` on `error {id}` (a host from an older build), with `HostRequestLostError` on disconnect or `gone`, and with `HostRequestTimeoutError` after `timeoutMs`. It is never re-sent. An older core ignores an unknown `t` (`client.ts:501`).
6. In `claude-sdk-mode.ts`, `request` refuses with `no-session` under the same conditions as `control()` (`:843-857`) and otherwise awaits `runClaudeExtOp` off the command chain.
7. Inside `claude-ext-ops.ts`, ops that change the session (`toggle`, `reconnect`, `dynamic-add`, `dynamic-remove`, `hold`, `reload-plugins`) run one at a time on that session's own chain; reads run at once. This chain is not the host's command chain, so a slow connect never delays a message.

Timeouts the core passes: 15 s for reads and simple changes, 45 s for `dynamic-add` and `reload-plugins` (F29), 10 min for `login-wait`.

### 3.4 The op table (pinned; `host/claude-ext-ops.ts`)

`runClaudeExtOp(q, op, args, state): Promise<unknown>`. `state` belongs to the host process: the launch hold it was started with and `dynamic: Map<name, {definition, fingerprint}>`. Each op first checks `typeof q[method] === "function"`; a missing method, or an error whose text starts with `Unsupported control request subtype`, becomes `ExtOpError("unsupported")`. `errorCode === "reload_plugins_busy"` becomes `ExtOpError("busy")`. Every status row passes through `redactMcpStatus` (`redactMcpConfig` applied to the row's `config`, §3.9) before it leaves the module.

| Op | Args | SDK call | Returns |
| --- | --- | --- | --- |
| `capabilities` | — | none | `{ops: {[op]: boolean}, claudeVersion, launch: {disabledMcpjsonServers, deniedMcpServers, strict, reason?}, dynamic: [{name, fingerprint}]}`. The host reports the hold it was launched with and what it runs as dynamic, so a core that restarted does not have to remember either |
| `status` | — | `mcpServerStatus()` | redacted rows |
| `toggle` | `{name, enabled}` | `toggleMcpServer` | — |
| `reconnect` | `{name}` | `reconnectMcpServer` | — |
| `auth-start` | `{name}` | `mcpAuthenticate(name)` | `{authUrl, callbackExpected, requiresUserAction}` |
| `auth-callback` | `{name, url}` | `mcpSubmitOAuthCallbackUrl` only; the core then does the guarded reconnect (§3.7) | — |
| `auth-clear` | `{name}` | `mcpClearAuth` | — |
| `dynamic-add` | `{name, definition, fingerprint}` | sets the entry in `state.dynamic`, then `setMcpServers(every definition in state.dynamic)` (F6: each call replaces the set) | `{connected, error?}`; the entry stays in the set when the connect fails |
| `dynamic-remove` | `{name}` | deletes the entry, then `setMcpServers(the rest)` | — |
| `hold` | `{disabledMcpjsonServers}` | `applyFlagSettings` | — |
| `reload-plugins` | `{holdOnCacheImpact}` | `reloadPlugins({holdOnCacheImpact})`. `refuseIfBusy` is not used: Agetor reloads only when no turn is open, and the two flags together are not measured | `{held, cacheImpact?, errorCount, servers}` |
| `reload-skills` | — | `reloadSkills()` | `{count}` |
| `skills` / `rules` / `hooks` / `info` | — | `getSkillsDialog` / `listPermissionRules` / `getHooksListing` / `getStatus` + `accountInfo` | the shapes of F16, F17 |
| `login-start` | — | `claudeAuthenticate(true)` | `{manualUrl, automaticUrl}` |
| `login-code` | `{code, state}` | `claudeOAuthCallback` | — |
| `login-wait` | — | `claudeOAuthWaitForCompletion` | `{done}` |

### 3.5 Who answers (`claude-ext/session.ts`)

`ExtSessions.get(scope)`, first match:

| # | Scope | Condition | Answered by |
| --- | --- | --- | --- |
| 1 | `{task}` | the task's harness is not `claude-code` | refused, `invalid` |
| 2 | `{task}` | the driver has a connected session for the task (`liveSdkSession`, `claude-sdk-driver.ts:2042`) | that host, through `HostClient.request`. If it answers `no-session` (the session is ending), a read falls through to the rows below and a change answers `ext-no-session` |
| 3 | `{task}` | no live session; the task has no prepared folder yet (it never started) | a child in the neutral folder; project rows are replaced by one "Start the task once to see this repository's servers" row |
| 4 | `{task}` | no live session; `isClaudeTrusted(task)` is true | a child with the task's folder as working folder |
| 5 | `{task}` | no live session; not trusted, or the trust lookup failed | a child in the neutral folder; project rows are replaced by one "trust this folder first" row |
| 6 | `{harness}` | — | a child in the neutral folder (`extProbeCwd()` = `<dataDir>/discovery/probe-cwd`) |

- **Trust.** `isClaudeTrusted(task)` is a new read-only export of `claude-trust.ts`: the same targets and the same decision as `ensureClaudeTrust` (every repository of the task, both path forms), `false` on any failure, and it never makes a grant. It is the only trust decision outside a launch, and `claude-trust-launch-paths.test.ts` pins that `session.ts` and `claude-cli.ts` use nothing else.
- **The child.** `resolveHostCommand({args: ["ext-session"]})` + `coreSpawn` with the environment of §3.9. Its first stdin line is `{bin, cwd, settings, extraArgs}`; then one `{id, op, args}` per line in and one `{id, ok, …}` per line out. Session options: `persistSession: false`, `settings: {disableAllHooks: true, ...hold}`, `settingSources: ["user","project","local"]`, `spawnClaudeCodeProcess: spawnThroughCore` (exported from `host/claude-usage.ts`). It exits on stdin EOF.
- **Every child gets a hold for its own folder**, the neutral folder included, because Claude reads `.mcp.json` from that folder's parents too (F7): `claudeExtLaunchHold({…, census: "stored"})` runs steps 0–4 of §3.6 and takes the deny-list from the stored census only. It never starts a census, so it cannot wait on itself.
- **Kinds.** The core keeps at most one child per `(harness, folder, purpose)`; purposes are `manager` and `census`. `ExtSessions.census(harnessId)` starts a `census` child in the neutral folder with the same steps 0–4 and **no** deny-list, reads the status once and closes it. `ExtSessions.accountChild(harnessId)` is the neutral-folder `manager` child; account sign-in and `info` always use it, also from a task.
- **Lifetime.** A `manager` child closes two minutes after its last request unless a sign-in is open (then ten minutes). `closeForTask(taskId)` closes a task-folder child before the task's hosts are ended on delete and archive; `closeForHarness(id)` when an account is removed or switched off. No quit step is added: a child exits when its stdin closes, which happens when the core exits for any reason.
- Hooks never run in a child; the Hooks tab therefore lists from the settings files (§3.10). On/off is not offered at account scope: Claude stores it under the working folder's repository (F13), and the neutral folder is nobody's repository.

### 3.6 What may start at launch (`claude-ext/launch-hold.ts`, pinned)

`claudeExtLaunchHold({harness, cwd, claudeVersion, taskId?, census}) → LaunchHold` (§3.18), where `census` is `"run"` for a task launch and `"stored"` or `"none"` for a child. It is called from `spawnClaudeOnHost` and from `session.ts`, and nowhere else. Steps:

0. `holdSwitchedOff()` (`AGETOR_CLAUDE_EXT_HOLD` is `0`, `false`, `off` or `no`) → `{settings: {}, strict: false, pending: [], reason: "switched-off"}` (the kill switch, §7.6). Stop.
1. `chain = readProjectMcpChain(cwd)`: for `cwd` and each parent up to `/`, `readTaskDirFile(<dir>/.mcp.json, 1 MB)`, all started together. Outcomes per file: **missing** → skip; **ok and parses** → its servers; **ok but not JSON** → skip (Claude cannot load it either); **error** (denied, too large, timed out) → a quick error is retried once, a timeout is not; then the whole result is `unknown`.
2. `unknown` → `{strict: true, reason: "unreadable"}` (K7). Stop.
3. Classify every `(file folder, name, entry)` with §3.7. `held` = every name with at least one entry that is not `approved`.
4. `held` is not empty: the version of the binary about to run is asked (`askVersion`, `cachedCliVersionOfThisBinary`, bounded at 5 s). Below `2.1.348` → `{strict: true, reason: "claude-too-old"}`. Unknown (no answer in time, or one that cannot be read) → `{strict: true, reason: "error"}`, a check that could not be made (`canHold` in `launch-hold.ts`). Stop.
5. Deny-list. `census: "none"` → empty. `"stored"` → the stored census's hidden connectors. `"run"` → the same, and with nothing stored: when no plugin enabled for the account declares a server, an empty census is stored and nothing is started; otherwise `Census.run(harness)` now, bounded at 8 s; if it fails the deny-list is empty and nothing is stored (owner (grill) D30). Two launches of one account share one running census.
6. Return `{settings: {disabledMcpjsonServers: held, deniedMcpServers: denied.map(serverName)}, strict: false, pending}`. Both lists add to whatever the user's own settings already hold (F2), and the hold wins over a repository that enables its own servers (F28).

The function never throws: any failure inside it returns `{strict: true, reason: "error"}`.

`buildClaudeLaunch` puts `settings.*` into `ClaudeLaunch.settings` and, for `strict`, sets `extraArgs["strict-mcp-config"] = null`, which starts no MCP server except those given with `--mcp-config` (F27). `buildSdkOptions` copies the two new keys by name. After the first status read of a session, any held name present with scope `project` is a **hold violation**: it is listed in `overview.violations` with a danger notice ("Claude started `<name>` before you approved it. Update Claude Code.") and nothing else is done.

### 3.7 Project-server approval (`claude-ext/approvals.ts`, pinned)

- **Key.** An approval belongs to one file and one name. `fileKey(folder)`: `resolveRepoRoots(cwd)` (`config-read.ts`, a git child) gives the worktree root `W` and the main checkout `M`. A folder at or below `W` has the key `M` + its path below `W`, so the approval follows the repository into every task. A folder above `W`, or with no repository, has the key `taskDirRealpath(folder)`; a folder whose `.git` git refuses to read, twice in a row, has the key `folder:` + its real path (`OWN_FOLDER_KEY`, fix round 1), and Claude's own record is not taken over there. A lookup that fails makes the entry `pending`.
- **Fingerprint.** SHA-256 of `canonicalMcpDefinition(entry)`: the **whole** entry as written in the file, every key, sorted, before any `${VAR}` expansion. A key Agetor does not know (such as `headersHelper`) changes it.
- **Claude's own record** is read from three places a clone cannot ship: the account's `.claude.json` (`projects.<path>.enabledMcpjsonServers` / `disabledMcpjsonServers`, for `M` and for the working folder's real path), the account's `settings.json`, and the main checkout's `.claude/settings.local.json` **when git does not track it**. A read that fails counts as "nothing recorded there". Rejected in any of them → `rejected`; else approved in any → `approved`.

`classify(rows, fingerprint, own)`, first match. Since fix round 1 (migration 106) Agetor keeps one row per file, name **and fingerprint**: an answer replaces only an answer about the same definition, and the answers about other definitions of the name stay.

| # | Agetor's rows for `(fileKey, name)` | Claude's own record | Result |
| --- | --- | --- | --- |
| 1 | one is approved for this fingerprint | any | `approved` |
| 2 | one is rejected for this fingerprint | any | `rejected` (held, listed, no notice) |
| 3 | some, none for this fingerprint | any | `pending-changed` (held, notice says it changed) |
| 4 | none | rejected | `rejected` (held, no row written) |
| 5 | none | approved | insert `approved`, source `terminal`, current fingerprint → `approved` |
| 6 | none | none or unknown | `pending-new` (held, notice) |

A pending row shows the file's entry as written, values included: the user approves what they can see, and the file is the repository's own.

**`approve(scope, {name, folder, fingerprint})` / `reject(…)`:** re-read the chain for the scope's folder; no entry `(folder, name)` → `not-found`; a fingerprint other than the one the caller was shown → `ext-changed`; write the row for that definition (an answer given during a turn, approval or rejection, is also kept in `claudeExt:asks` until the session has it); then `reconcileSession` (below) for the acting session, at the user's request. `folder` is only compared with the chain's folders; the core never opens it.

**`reconcileSession(session, {userAsked})`** is level-triggered: it compares what should run with what the host says runs, so nothing is lost when the core restarts. It runs after an approve or reject, at every `sessionIdle`, after every guarded reload and on `POST /claude-ext/session/apply`. It never runs while a turn is open.

1. `caps = capabilities`, `status`, the chain and its classification.
2. For each entry of `caps.dynamic`: the definition it runs was rejected, or the name left the chain, or (in the session where it was given) it was rejected just now → `dynamic-remove`. An answer touches only the server it is about (`reconcile(s, userAsked, only?)`, fix round 1).
3. (As changed by E2, E4 and E5, §11.2.) On a strict session nothing is wanted. Otherwise a name is **wanted** when `status` has no row of that name with scope `project`, exactly one file of the chain defines it, that entry is `approved`, and it holds no `${` (F29: Claude would not expand it). Other approved-but-held names load from the next session, and the overview says "Restart session to load it".
4. For each wanted name that is not in `caps.dynamic`, or is there with another fingerprint, or is there but absent from `status`: `dynamic-add` with the entry and its fingerprint **when** `userAsked`, or the session has no finished turn yet (nothing is cached). Otherwise it counts in `waitingChanges` until the user picks "Apply now" (owner (grill) D31).
5. A dynamic entry whose file entry became `pending-changed` is left alone: the approved definition keeps running, and the notice says the file changed.

**`guardSession(session)`** runs before every reload Agetor starts: with the kill switch off it sends nothing; otherwise `hold {disabledMcpjsonServers: every chain name with an entry that is not approved ∪ every name in caps.dynamic}` (F8, F9), and `reconcileSession` runs after the reload.

**`guardedReconnect(session, name)`** is the only way Agetor reconnects a server: for a name the chain defines, it classifies the current entry first and refuses `ext-changed` unless it is `approved`. It is used by the reconnect route, after a sign-in callback and when a sign-in reaches other sessions (§3.11). Switching **on** a chain-defined name whose entry is not `approved` is refused the same way (what Claude starts then is not measured).

After a reject or a changed file, a server that Claude loaded as a normal project server stays up until the session restarts (F8); the overview says "Restart session to stop it".

### 3.8 Duplicate connectors (`claude-ext/census.ts`)

The stored census of an account is the set of claude.ai connectors to hide, each with the plugin server it duplicates. It is the server-managed preference `claudeExt:census:<harnessId>`, and it is fed two ways:

- **Before a launch with nothing stored** (§3.6 step 5): `ExtSessions.census(harness)` starts a child with no deny-list. Connectors = rows with scope `claudeai`. Suppressed = servers of plugins enabled for the account (`readPluginServersOnDisk`) that are absent from the status. A suppressed server is matched to the connector whose `config.url` has the same scheme, host and path (`normalizeMcpUrl` drops the query and user-info on both sides, so redaction does not matter).
- **From every status read of a live task session**: an enabled plugin server (project- and local-scope plugins included) absent from the status while a connector with the same address is present is added to the stored set, and the overview offers "Restart session" (reason `duplicate-found`). This also catches a plugin installed from a terminal. A live session never removes an entry, because one launched with the deny-list cannot see the connector at all.

A suppressed server with no match is `unidentified`: the manager shows it with a "Choose the connector to hide" picker, and the pick is stored. Entries are removed only by a census child run: after a plugin or connector change made through the manager, when the manager opens and the record is older than a day, and on "Check again". If Claude stops dropping the plugin server, nothing is suppressed and nothing is denied.

### 3.9 Running `claude`, and secrets (`claude-ext/claude-cli.ts`)

`runClaudeCli(harness, {args, stdin?, env?, cwd}) → {exitCode, stdout, stderr, json?}` uses `coreSpawn([resolveBin(harness), ...args], {stdin: "pipe", stdout: "pipe", stderr: "pipe", env, cwd})`, bounded at 120 s (a request the user made).

- **Environment.** `childEnv({...harnessEnv(harness), ...env})` without the two marks of another Claude session, `CLAUDE_CODE_CHILD_SESSION` and `CLAUDE_CODE_ENTRYPOINT` (`withoutClaudeSessionMarks`, `claudeAccountEnv`): `claude` refuses a definition on stdin when it believes it runs inside a Claude Code session (F30). Fix round 1 (owner decision): every other inherited `CLAUDE*` variable stays, as a terminal keeps it (the Bedrock and Vertex switches, an OAuth token); the build removed them all.
- **Result.** `json` is the whole stdout when it parses, else its last line that parses. A command failed when the exit code is not 0 **or** `json.outcome === "failed"`.
- **Folder.** The task's folder only for scope `local` or `project` and only when `isClaudeTrusted(task)`; otherwise the neutral folder.
- A server definition always goes as `claude mcp add-json <name> - --scope <s>` with the JSON on stdin. Plugin option values go to `plugin configure --values-stdin`. An OAuth client secret goes in `MCP_CLIENT_SECRET` with `--client-secret` (F31). No argument ever holds a header, an environment value or a secret.
- Never used: `claude mcp list`, `claude mcp get` (F24).
- **Redaction.** `redactMcpConfig` (`src/shared/claude-ext.ts`): header values and environment values become `•••`; a URL loses its user-info and query; an argument `--…key|token|secret|password…=value` loses its value, and so does the argument after a bare `--…key|token|secret|password…` flag. Applied in `claude-ext-ops.ts` and again in `routes.ts`.
- **Forwarded text.** Before Claude's stdout or stderr is put in an error, `scrubSecrets(text, values)` removes every secret value the request itself carried and applies the same argument rule. `stdout`, `stderr` and request bodies of these routes are never written to `core.log`.
- **Editing a server.** `add-json` refuses a name that exists (F31), so an edit is remove then add, restoring the old entry if the add fails. Before the remove, the old entry is written to `<dataDir>/claude-ext-server-edits/` (`server-edit-journal.ts`, fix round 1), and the next start puts back an entry an interrupted edit left removed. A field the form sends back as `•••` keeps its stored value; a field it omits is removed (fix round 1: "omitted keeps" made a key impossible to delete). The core reads the old entry from the account file (no-follow) and merges it in memory (`mergeMaskedDefinition`).

### 3.10 Editing Claude's settings (`claude-ext/settings-edit.ts`, `settings-files.ts`)

Targets:

| Target | File | Read / write | Used for |
| --- | --- | --- | --- |
| `user` | `<config dir>/settings.json` | `readAccountFileText`, `atomicWriteFile` with `root` | "All my projects" |
| `own` | a backup account's own `<config dir>/settings.json` | as `user` | listing, changing and removing what only that account has (fix round 1) |
| `local` | `.claude/settings.local.json` where Claude keeps "Only me" (`settingsFoldersOf`, fix round 1): the main checkout's when it, its `.git` and its `.claude` belong to the user, else the session folder's own | `readClaudeDirFile` / `writeClaudeDirFile` (fix round 1: never through a link at `.claude` or the file) | "Only me, this repository": every add |
| `local-worktree` | the session folder's own `.claude/settings.local.json` | the same | listing, and removing or changing an entry that is already there (F20: Claude reads both local files) |
| `project` | `<session folder>/.claude/settings.json` | the same | "Shared with the project" |

Fix round 1: a project or local file whose `.claude` is an account's own settings folder (a task in the home folder) is not offered, and an edit of it is refused (`isAccountSettingsFolder`).

`local`, `local-worktree` and `project` exist only for a single-repository task (owner (grill) D26); a multi-repository task is offered `user` only.

`editClaudeSettings(target, edit)`:

1. Take the lock: the injected `AccountWrite` for `user`; `withSettingsPathLock(path)` otherwise. `hook-installer.ts`'s `repairClaudeSettings`, which rewrites `<cwd>/.claude/settings.local.json` at each launch, takes the same path lock.
2. `user` only: `lstat` the file; a symbolic link is refused with `ext-settings-symlink`, naming the link, in every mode (the account helpers follow or replace a link depending on a switch, and neither is right for a dotfiles link).
3. Read. Missing → `{}`. Not strict JSON → refuse `ext-settings-unparsable`, write nothing.
4. Apply one typed edit: `rule-add`, `rule-remove`, `folder-add`, `folder-remove`, `skill-state`, `hook-add`, `hook-update`, `hook-remove`. There is no generic path write. `skill-state: "on"` removes the entry. Removing or updating an entry that is not there → `not-found`. `hook-update` and `hook-remove` carry the entry they expect and refuse `ext-changed` when it differs.
5. Serialize with the file's own indent and final newline; untouched keys keep their order and value.
6. Re-read; if the text changed since step 3, start again once, then refuse `ext-settings-conflict`.
7. Save the old text (or a "the file did not exist" marker) to `<dataDir>/claude-ext-backups/<hash of path>/<time>.json` (0600 in a 0700 folder; the newest 20 are kept), then write atomically.
8. A `settings.local.json` created here is added to the repository's `info/exclude` when `git check-ignore` (a `coreSpawn` git child) does not already cover it; the exclude file is read and written with the task-directory helpers, in `settings-files.ts`.

`undo(backupId)` restores the backup, or deletes a file the edit created, when the file still holds what that edit wrote. Listing: rules come from the session's `rules` op when one answers (it adds managed and plugin rows, read-only), otherwise from the files; folders and hooks always come from the files, with the session adding read-only plugin and managed hooks. The hook event list is the session's catalog when it gives one, else the static `HOOK_EVENTS` of `src/shared/claude-ext.ts` (F17 as measured on 2.1.348).

### 3.11 Other sessions and stacks (`propagate.ts`, `account-write.ts`)

`withAccountWrite(harness, fn)`: resolves the write account (the stack's first member when `harness` is a backup, else `harness`), runs `fn({writeAccount, members, mirrorsSettings})` under that account's lock (the mirror's per-destination lock, exported from `harness-mirror.ts`), then, after releasing it, runs `mirrorStack(stack, {})` when the account is in a stack. `mirrorsSettings` is false for a stack in safe mode (`stack.mirrorMode === "safe"`), where the mirror leaves `permissions` and `hooks` alone on purpose (`docs/architecture/harness-stacks.md`): there a rule, folder or hook change is written to the write account only, and the manager's header says "Rules and hooks stay on `<first account>`; this stack does not copy them". The lock serializes Agetor's own changes and mirror writes into that account; a mirror started by a swap can still read the first account in the middle of a `claude` command, and the mirror that follows the change repairs that.

`afterChange(harness, change, acting?)` is called after `withAccountWrite` has returned, so the stack's other accounts already hold the copy. It marks sessions stale and applies at once where it can:

| Change | Sessions it concerns | Catch-up action |
| --- | --- | --- |
| `config` (server, plugin, marketplace, plugin options) | every live session of the write account and of its stack's other accounts; with `own`, that account's only | `guardSession`, then `reload-plugins {holdOnCacheImpact: true}`, then `reconcileSession` |
| `auth {name}` | live sessions of the **same** account | `guardedReconnect(name)` |
| `toggle {name, enabled, key}` | live sessions of the stack's accounts whose repository is `key` (fix round 1; before: the same account only) | `toggle` |
| `skills` | live sessions of the write account and its stack | `reload-skills` |
| `settings` | none (F19) | — |
| `approval` | every live session, any account | `reconcileSession` (it does nothing for a session whose chain lacks the file) |

A session is caught up when it has no open turn (`turnOpen` of `liveSdkSessionsView()`, not `isIdle()`, which a sign-in hold also makes false): at once if none is open, else at the driver's `sessionIdle` (a turn ended, a host attached, a replay finished). `busy` leaves it stale. `held: true`, or a server waiting under step 4 of `reconcileSession`, leaves it stale and counts it in `waitingChanges`; `POST /claude-ext/session/apply {mode: "now"}` then reloads without the hold and reconciles with `userAsked`, and `{mode: "next-session"}` clears the marks (owner (grill) D31). The acting session takes the same path in the same request. After a core restart every live Claude session is stale for `config` and `approval` once.

**The replace gate (fix round 1, owner decision).** A change on a stack is made for the whole stack and asked about first: before it, the copy that would follow is worked out dry (`mirrorReplacements`), and what it would take from another account that only that account has is named; the change is refused with `ext-stack-replaces` until the request accepts exactly that list (`acceptReplace`, `withAcceptedReplacements`). A backup's own values are listed and can be changed and removed on that account only (`own`). `mirrored` counts only what the copy left out of the files the change touched.

**On/off on a stack.** A switch made in a session is stored by Claude in that session's own account (F13). Since fix round 1 it reaches the sessions of that repository on every account of the stack: off everywhere, on only where the account has it stored on (`holdsSwitch`). On a backup account the route therefore also applies the same switch to the first account, through a `manager` child of the first account in the same folder, and the mirror (T7) copies it on from there.

### 3.12 Notices and the overview (`notices.ts`)

`GET /claude-ext/overview?task=` starts nothing. It returns:

```ts
{ session: "live" | "none", supported: boolean,          // false: the host is from an older build
  pending: { name, folder, entry, fingerprint, state: "new" | "changed", liveConnect: boolean }[],
  attention: { name, status }[], asks: { id, server, url? }[], quiet: number, waitingChanges: number,
  restart: "stale-server" | "load-approved" | "duplicate-found" | "signed-in" | null,
  strict: "unreadable" | "claude-too-old" | "error" | null, holdOff: boolean, violations: string[],
  stack: { writeAccount, members, mirrorsSettings } | null }
```

- `attention`: a server whose last known status is `failed` or `needs-auth` **and** that has a row in `claude_ext_seen_servers` for that account (owner (grill) D21). `quiet` counts the other not-connected servers. A seen-row's `scope_key` is the session's repository (the main checkout's path), or `""` in the neutral folder.
- The last known status is refreshed at every `sessionIdle`, at every manager read, and once 5 s after a launch (`claudeExtSessionLaunched(taskId)`, called by the orchestrator; the one timer is in `notices.ts`). A `connected` row upserts `claude_ext_seen_servers`. The same read feeds the census (§3.8) and the hold-violation check (§3.6).
- `asks`: MCP requests parked because no run is open; answering goes through the driver to the existing `answer` command.
- `restart`: `stale-server` when a server that is not approved still runs as a project server; `load-approved` when an approved server cannot be connected live (§3.7 step 3); `duplicate-found` (§3.8); `signed-in` when a sign-in to the account finished after the session started. A server that connected live sets nothing.
- `strict`, `holdOff` and the launch lists come from the host's `capabilities` for a live session, so they are right after a core restart.
- A change in this state broadcasts `{type: "claude_ext_changed", harnessId, taskId?}` with `broadcastAppEvent` (`quit-guard.ts:46`), never `publishGlobalEvent`: the phone's gateway subscribes to global events and must not see these. Nothing else is pushed.

### 3.13 Routes (pinned; all `app+cli`, `remote: "none"`)

Scope is the query parameter `task` or `harness`, exactly one. Handlers live in `claude-ext/routes.ts`; `server.ts` holds each key and a one-line delegate, and reads any filesystem path itself so the policy test's scanner sees it. Routes that write into an account folder call `gateStackMemberRoots`.

| Key | Methods | Notes |
| --- | --- | --- |
| `/claude-ext/overview` | GET | §3.12 |
| `/claude-ext/servers` | GET, POST | list (live rows + held, rejected and hidden rows); add `{definition \| json \| line, scope, name, clientSecret?}` |
| `/claude-ext/servers/:name` | PUT, DELETE | edit (§3.9); a parent folder's or a plugin's server has neither |
| `/claude-ext/servers/:name/toggle` | POST | task scope only |
| `/claude-ext/servers/:name/reconnect` | POST | `guardedReconnect` |
| `/claude-ext/servers/:name/sign-in`, `/sign-in/callback`, `/sign-in/cancel`, `/sign-out` | POST | cancel ends the release hold |
| `/claude-ext/connectors` | POST | `claude mcp add --web`; on failure the answer carries the claude.ai connectors page link |
| `/claude-ext/census` | GET, POST, PUT | read, check again, store a picked connector or clear it (`connector: null`, fix round 1) |
| `/claude-ext/project-servers/:name/approve`, `/reject` | POST | body `{folder, fingerprint}`; `pathParamsExempt` ("compared with the chain as text, never opened") |
| `/claude-ext/asks/:id/answer` | POST | |
| `/claude-ext/plugins` | GET | installed, available, marketplaces |
| `/claude-ext/plugins/install` | POST | `{plugin, scope, acceptCommand?}`; `409 ext-confirm-command` with the command and its hash when Claude wants one confirmed |
| `/claude-ext/plugins/:id` | GET | details (text from `plugin details`) |
| `/claude-ext/plugins/:id/update`, `/turn-on`, `/turn-off`, `/uninstall` | POST | `{scope}` |
| `/claude-ext/plugins/:id/options` | GET, PUT | values on stdin |
| `/claude-ext/marketplaces` | POST | `{source, scope}`; `pathParamsExempt` ("read only by the `claude` child") |
| `/claude-ext/marketplaces/:name` | DELETE | |
| `/claude-ext/marketplaces/:name/update` | POST | |
| `/claude-ext/skills` | GET, POST | list; create `{name, description, body, scope}` |
| `/claude-ext/skills/reload` | POST | |
| `/claude-ext/skills/:name/state` | PUT | `{state, scope}` |
| `/claude-ext/skills/import/preview` | POST | `{path}` or `{git}`; `pathParams: BODY_PATH`. The files are copied into a snapshot under the data folder and listed from there |
| `/claude-ext/skills/import` | POST | `{previewId, scope}`; copies from that snapshot, so what is installed is what was shown |
| `/claude-ext/rules` | GET, POST | list; add `{behavior, rule, scope}` |
| `/claude-ext/rules/remove` | POST | `{behavior, rule, source}` |
| `/claude-ext/folders`, `/claude-ext/folders/remove` | POST | `{folder, scope}`; `pathParamsExempt` ("stored as text") |
| `/claude-ext/hooks` | GET, POST | |
| `/claude-ext/hooks/update`, `/claude-ext/hooks/remove` | POST | |
| `/claude-ext/settings/undo` | POST | `{backupId}` |
| `/claude-ext/account` | GET | status sections, account, stack, and `signIn: "none" \| "open" \| "done" \| "failed"` |
| `/claude-ext/account/sign-in`, `/claude-ext/account/sign-in/code` | POST | the core waits for the end itself and broadcasts the change |
| `/claude-ext/reload` | POST | the guarded reload |
| `/claude-ext/session/apply` | POST | task scope only; `{mode: "now" \| "next-session"}` (§3.11) |
| `/claude-ext/session/restart` | POST | task scope only; `409 ext-busy` while a turn runs |
| `/claude-ext/jobs/:id` | GET | the result of a request that answered `pending` |

**Response budget.** The webview has about six connections and three are streams while a task is open (`docs/architecture/run-panel.md`). A route that can run long answers within 1.5 s (fix round 1: every route that changes something, the settings edits and the undo included, since any change can wait for a lock, a `claude` command, a stack's copy or a session; the ones that hold the request open are the reads, the start and cancel of a sign-in, the account sign-in and its code, a connector pick, an answer to a server's request and the session restart): the result if it finished, else `202 {pending: true, jobId}`. The work continues, its result is kept in memory for ten minutes under the job id, and `claude_ext_changed` tells the app to read it. The CLI polls the job.

Opening a file or folder reuses the app-only `/open-path` and `/reveal-path`, and a link `/open-external`; the CLI prints the path or link. Error bodies are `{error, code}`:

| Code | Meaning |
| --- | --- |
| `invalid`, `not-found` | as elsewhere |
| `ext-unsupported` | the task's host is from an older build: "Restart session" |
| `ext-cli-too-old` | this `claude` does not know the request: "needs Claude Code 2.1.348 or newer; this account has `<version>`" |
| `ext-signin-unsupported` | the same, for a sign-in request; carries `terminal: true` |
| `ext-no-session`, `ext-busy`, `ext-held`, `ext-not-trusted`, `ext-server-off` | the session ended; a turn is open; a reload waits for a choice; the folder is not trusted; the server is switched off |
| `ext-not-confirmed` | the request was lost or timed out: the change may or may not have applied, and the next read shows the truth |
| `ext-changed` | the definition or entry is not the one the caller saw |
| `ext-confirm-command` | an install wants a command confirmed |
| `ext-claude-failed` | a `claude` command failed; carries Claude's scrubbed message |
| `ext-settings-unparsable`, `ext-settings-conflict`, `ext-settings-symlink` | §3.10 |
| `ext-stack-replaces` | fix round 1: the copy after the change would replace what only another account of the stack has; carries `{replaces, accept}` (§3.11) |

### 3.14 CLI (pinned; `src/cli/commands/claude-ext.ts`)

`agetor claude <area> <verb> (--task <id> | --harness <id>) [--scope user|local|project] [--yes] [--json]`

| Area | Verbs |
| --- | --- |
| `mcp` | `ls`, `add --line -`, `add-json [<name>] -`, `edit <name> - [--own]`, `rm [--own]`, `on`, `off`, `reconnect`, `login [--callback <url\|->] [--cancel] [--no-wait]`, `logout`, `approve`, `reject`, `connector-add`, `census [--check] [--hide <connector> --for <server>] [--clear --for <server>]` |
| `plugin` | `ls`, `install`, `update`, `enable`, `disable`, `uninstall`, `options [-] [--clear <key>]…`, `details` |
| `marketplace` | `ls`, `add`, `rm`, `update` |
| `skills` | `ls`, `reload`, `set`, `create`, `import [--only <name>]… [--show-text]` |
| `permissions` | `ls`, `add`, `rm [--own]`, `add-dir`, `rm-dir [--own]` |
| `hooks` | `ls`, `add`, `edit`, `rm` |
| (none) | `status`, `login`, `reload`, `apply [--next-session]`, `restart`, `undo`, `asks`, `answer <id>` |

A definition, a pasted line and option values are read from stdin, never from the CLI's own arguments: `mcp add` given a header or environment flag refuses and points to `add --line -` or `add-json <name> -`. `add`, `add-json`, `edit`, `install`, `marketplace add`, `skills import`, `approve`, `hooks add|edit` and `connector-add` print what the app's confirmation shows and ask yes or no; `--yes` skips it; with no terminal and no `--yes` they refuse (owner (grill) D19; the `compact` command is the pattern, `src/cli/commands/compact.ts:105-163`). An install that wants a command confirmed prints the command and asks again; `--yes` answers that too, by passing the hash Claude reported. `login` prints the address and waits until the server connects, or returns with `--no-wait`. A command that got `pending` polls its job. Every name, message and error is printed through `escapeControlChars` / `escapeFreeText`.

### 3.15 Webview

- **Store** `lib/claude-ext-store.ts` (`useSyncExternalStore`): `{open: {scope, tab, focus?, intent?} | null, overviews: Map<taskId, Overview>, jobs, version}`; `openClaudeExt`, `closeClaudeExt`, `publishClaudeExtChanged`. `App.tsx` forwards `claude_ext_changed` into it and renders `<ClaudeExtDialog>` once at app level, outside the run panel's transformed `<aside>`. The store allows one poll and one action in flight for the window, refetches an overview at most once per event, and waits for the stream to be ready before a refetch.
- **Window** `components/claude-ext/ClaudeExtDialog.tsx`: `SettingsDialog`'s shell (`max-w-4xl max-h-[85vh]`), a header naming the scope (task title, account label and email, and the stack line "Changes are made on `<first account>` and copied to the others"), a vertical tab list built on a new `ui/tabs.tsx`, and one pane per tab. While open it polls the active tab every 5 s, skipping a tick while a request is in flight.
- **Fields**: every raw `Input` / `Textarea` in the manager lives in `components/claude-ext/fields.tsx` (`ExtTextField`, `ExtCodeField`, `ExtSecretField`). No manager field has a microphone: they hold configuration values, and the three wrappers are listed once in the dictation test's exclusions with that reason.
- **Entry points** (`RunPanel.tsx`): an icon-only header button with a count (muted for `quiet`, warning for `attention + pending + asks + waitingChanges`); `ClaudeExtNotice` under `RunNotes`; `interceptManagerSlash()` at the top of `send` and before the Enter handler's `!canSend` branch; manager rows merged into `capabilities.commands` for a Claude task; an "Open" action on the command chip of an old `/mcp`-family message; "Open link" and "Copy link" on the MCP link card (`isClaudeLinkCard`, `claudeLinkCardUrl` in `src/shared/tmux-choice-class.ts`). `ExtensionPicker` gets a footer action and the same action in its empty state. `HarnessAccountRow` gets an "Extensions" button for `claude-code` rows.
- **Refresh**: `useAgentCapabilities` and `SkillsPicker` re-fetch when the store's `version` changes.

### 3.16 Storage

Migration `105_claude_ext.sql`:

```sql
CREATE TABLE claude_mcp_approvals (
  file_key TEXT NOT NULL, server_name TEXT NOT NULL, fingerprint TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved','rejected')),
  source TEXT NOT NULL CHECK (source IN ('agetor','terminal')),
  decided_at INTEGER NOT NULL,
  PRIMARY KEY (file_key, server_name));
CREATE TABLE claude_ext_seen_servers (
  harness_id TEXT NOT NULL, scope_key TEXT NOT NULL, server_name TEXT NOT NULL,
  last_connected_at INTEGER NOT NULL,
  PRIMARY KEY (harness_id, scope_key, server_name));
```

`file_key` is §3.7's key: one row per file and name in 105, one per file, name and fingerprint since 106 (below). `scope_key` is the repository of the session that saw the server connect, or `""` (§3.12). Named ops in `db-core/ops/claude-ext.ts`: `claudeExt.approvalsFor`, `.setApproval`, `.adoptTerminalApproval` (insert-if-absent), `.seen`, `.markSeen`, `.forgetHarness`. Preferences with the prefix `claudeExt:` are server-managed: hidden from `GET /preferences` and refused on `PUT`, like `modelCatalog:` (`server.ts:4674-4716`). Migration 105 migrates no existing data.

Migration `106_claude_mcp_approvals_by_definition.sql` rebuilds `claude_mcp_approvals` with `PRIMARY KEY (file_key, server_name, fingerprint)`, so an answer replaces only an answer about the same definition and every other answer for the name stays (two worktrees of one repository share `file_key`). It copies every row of 105's table, with its decision, source and time.

### 3.17 Version gate

`EXT_MIN_CLAUDE = "2.1.348"` is the version every fact in §2.2 was measured on. It gates one thing: step 4 of §3.6. Everything else is detected per call (`unsupported` from the host op → `ext-cli-too-old`).

### 3.18 Core interfaces (pinned; tasks in one wave code against these)

A module of `src/bun/claude-ext/` reaches another one only through these, handed to its factory. All of them are declared in `types.ts` (T1) except where a file is named.

```ts
export type ExtScope = { task: string } | { harness: string };
export class ExtError extends Error { code: ExtErrorCode; status: number; extra?: Record<string, unknown> }
export interface ExtSession {
  kind: "live" | "child"; purpose?: "manager" | "census";
  harnessId: string; taskId?: string; cwd: string; repoKey: string | null;
  call<T = unknown>(op: ClaudeExtOp, args?: unknown, opts?: { timeoutMs?: number }): Promise<T>;
}
export interface ExtSessions {
  get(scope: ExtScope): Promise<ExtSession>;                        // §3.5; throws ExtError
  accountChild(harnessId: string): Promise<ExtSession>;             // neutral folder, purpose "manager"
  census(harnessId: string): Promise<ExtSession>;                   // neutral folder, no deny-list; the caller closes it
  live(filter?: { harnessIds?: string[] }): ExtSession[];           // live task sessions
  turnOpen(session: ExtSession): boolean;
  hasConversation(session: ExtSession): boolean;                    // at least one finished turn
  holdOpen(session: ExtSession, untilMs: number): void;             // a sign-in is open; 0 clears it
  close(session: ExtSession): Promise<void>;
  closeForTask(taskId: string, until: Promise<unknown>): Promise<void>; // no session for the task until `until` settles (E18)
  closeForHarness(harnessId: string): Promise<void>;
}
export interface LaunchHold {
  settings: { disabledMcpjsonServers?: string[]; deniedMcpServers?: { serverName: string }[] };
  strict: boolean; pending: PendingServer[]; reason?: "unreadable" | "claude-too-old" | "switched-off" | "error";
}
export interface ConfigRead {                                         // config-read.ts (T8)
  readProjectMcpChain(cwd: string): Promise<{ folder: string; servers: Record<string, unknown> }[] | "unknown">;
  resolveRepoRoots(cwd: string): Promise<{ top: string; main: string } | null>;
  readClaudeOwnApprovals(harness: Harness, roots: { main: string | null; cwd: string }): Promise<{ approved: Set<string>; rejected: Set<string> }>;
  readPluginServersOnDisk(harness: Harness, cwd?: string): Promise<{ plugin: string; server: string; url?: string }[]>;
  readStoredServer(harness: Harness, scope: string, name: string, cwd?: string): Promise<unknown | null>;
}
export interface ClaudeCli {                                          // claude-cli.ts (T8)
  run(harness: Harness, a: { args: string[]; stdin?: string; env?: Record<string, string>; cwd?: string; secrets?: string[] })
    : Promise<{ ok: boolean; exitCode: number; json?: any; message: string }>;   // message is already scrubbed
}
export interface SettingsEdit {                                       // settings-edit.ts (T6)
  edit(target: SettingsTarget, edit: SettingsEditOp): Promise<{ backupId: string | null; changed: boolean }>;
  undo(backupId: string): Promise<void>;
  read(target: SettingsTarget): Promise<{ exists: boolean; json: Record<string, unknown> | null; path: string }>;
}
export interface Approvals {                                          // approvals.ts (T11)
  chainFor(cwd: string, harness: Harness): Promise<ClassifiedEntry[] | "unknown">;   // {folder, fileKey, name, entry, fingerprint, state}
  approve(scope: ExtScope, a: { name: string; folder: string; fingerprint: string }): Promise<void>;
  reject(scope: ExtScope, a: { name: string; folder: string; fingerprint: string }): Promise<void>;
  reconcileSession(s: ExtSession, o: { userAsked: boolean }): Promise<{ waiting: number }>;
  guardSession(s: ExtSession): Promise<void>;
  guardedReconnect(s: ExtSession, name: string): Promise<void>;
  mayEnable(s: ExtSession, name: string): Promise<boolean>;
}
export interface Census {                                             // census.ts (T11)
  stored(harnessId: string): Promise<CensusRecord | null>;
  run(harnessId: string): Promise<CensusRecord>;                      // one at a time per account
  noteLiveStatus(s: ExtSession, rows: McpStatusRow[]): Promise<boolean>;   // true: a duplicate was added
  pick(harnessId: string, server: string, connector: string): Promise<void>;
  scheduleRefresh(harnessId: string): void;
}
export interface Notices {                                            // notices.ts (T9)
  overview(taskId: string): Promise<Overview>;
  noteStatus(s: ExtSession, rows: McpStatusRow[]): Promise<void>;     // seen-rows, attention, census, violations
  setRestart(taskId: string, reason: Overview["restart"]): void;
  sessionLaunched(taskId: string): void;                              // the one read 5 s after a launch
  changed(harnessId: string, taskId?: string): void;                  // broadcastAppEvent, only when the overview changed
}
export interface DriverView {                                         // implemented over claude-sdk-driver.ts (T10)
  parkedAsksOf(taskId: string): { id: string; server: string; url?: string }[];
  answerParkedAsk(taskId: string, id: string, answer: unknown): Promise<void>;
}
export type ExtChange =
  | { kind: "config" } | { kind: "skills" } | { kind: "settings" } | { kind: "approval" }
  | { kind: "auth"; name: string }
  | { kind: "toggle"; name: string; enabled: boolean; key: string };
export type AfterChange = (harnessId: string, change: ExtChange, acting?: ExtSession)
  => Promise<{ waiting: number; held: boolean }>;
export interface AccountWrite {
  <T>(harnessId: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>): Promise<T>;
}

// src/bun/claude-ext/index.ts  (T16) — services are built on the first call, so the import
// cycle with agents.ts (resolveBin, harnessEnv) is never evaluated at module load
export function getClaudeExt(): ClaudeExt;
export function claudeExtLaunchHold(a: { harness: Harness; cwd: string; claudeVersion: string | null; taskId?: string; census: "run" | "stored" | "none" }): Promise<LaunchHold>;  // never throws
export function claudeExtSessionIdle(taskId: string): void;
export function claudeExtSessionLaunched(taskId: string): void;
export function claudeExtCloseForTask(taskId: string): Promise<void>;

// src/bun/claude-trust.ts  (T8)
export function isClaudeTrusted(task: Task): Promise<boolean>;        // read-only; false on any failure

// src/bun/claude-sdk-options.ts  (T2):  BuildClaudeLaunchInput gains `extHold?: LaunchHold`

// src/bun/orchestrator.ts  (T14)
export function restartClaudeSession(taskId: string): Promise<{ ok: true } | { ok: false; code: "ext-busy" | "not-found" }>;

// src/bun/claude-sdk-driver.ts  (T10)
export function sdkExtRequest(taskId: string, op: ClaudeExtOp, args: unknown, opts: { timeoutMs: number }): Promise<unknown>;
export function liveSdkSessionsView(): { taskId: string; harnessId: string; cwd: string; turnOpen: boolean; finishedTurns: number; startedAt: number }[];
export function setSdkExtBusy(taskId: string, untilMs: number): void;
  // isIdle() is false until then. Setting and clearing both call noteIdle() and reviewIdleSessions(), so a
  // release that became due is taken at once. No timer in the driver: the ten-minute expiry timer is in
  // servers.ts (the core), which calls setSdkExtBusy(taskId, 0).
export function parkedAsksOf(taskId: string): { id: string; server: string; url?: string }[];
export function answerParkedAsk(taskId: string, id: string, answer: unknown): Promise<void>;
interface SdkDriverHooks { sessionIdle?(taskId: string): void }           // a turn ended, a host attached, a replay finished
// the spawn arguments gain `extHold?: LaunchHold`, passed through to buildClaudeLaunch
```

## 4. Work breakdown — implementation tasks

Every module under `src/bun/claude-ext/` exports a factory that takes its dependencies (`makeServers(deps)`, …), so it is unit-tested with fakes and assembled once in `claude-ext/index.ts`. The dependency interfaces are in `claude-ext/types.ts` (T1) exactly as §3.18 pins them, and a module reaches another module of the feature only through them. Unit tests sit beside the code and are owned by the same task. "§7.x" cites the matrices a task must satisfy.

| ID | Goal | Wave | Depends on | Risk | Wired by |
| --- | --- | --- | --- | --- | --- |
| T1 | Shared contract and core interfaces: types, slash parser, redaction, canonical definition, paste parsers, link-card helpers, app event | 1 | — | trust | imported by every later task |
| T4 | Claude stub: stateful MCP, plugin, skill, hook, rule, status and sign-in answers; `mcp`, `plugin`, `auth` subcommands; a fake marketplace | 1 | — | tests | `AGETOR_CLAUDE_BIN` in every test and e2e |
| T5 | Migration 105 and the `claudeExt.*` ops | 1 | — | data, migration | `db-core/ops/index.ts`, `db-async.ts` |
| T7 | Mirror: copy skill switches and per-repository on/off; export the per-account lock | 1 | — | data, state | `mirrorStack` (existing callers) and T9 |
| T2 | Host `request` / `reply` transport; the launch input's `extHold` | 2 | T1 | concurrency, state | `host/main.ts` `onCommand`; `buildClaudeLaunch` (called by the driver) |
| T6 | The settings-file editor | 2 | T1 | trust, data, state | T13c, T13d through T16 |
| T8 | Config readers, the `claude` runner, the read-only trust check, the shared neutral folder | 2 | T1 | trust, external | T10, T11, T13a–e |
| T15 | Discovery: look under the source repository; list local-scope plugins; one copy of the row types | 2 | T1 | none | `GET /agent-discovery` (existing) |
| T3 | Host op table, the SDK mode's `request`, the launch keys, the `ext-session` child | 3 | T2, T4 | external, trust, state | `claude-sdk-mode.ts` `request`; `host/main.ts` `argv[0] === "ext-session"` |
| T9 | `account-write.ts`, `propagate.ts`, `notices.ts` | 3 | T5, T7, T8 | concurrency, state | T16 (`index.ts`), T10 (`sessionIdle`) |
| T11 | `approvals.ts`, `launch-hold.ts`, `census.ts` | 3 | T5, T8 | trust, state | T14 (`spawnClaudeOnHost`), T10 (child launch) |
| T13a | `servers.ts` (servers, connectors, project servers, sign-in) | 3 | T8 | trust, external | T16 |
| T13b | `plugins.ts` (plugins, marketplaces, options) | 3 | T8 | trust, external | T16 |
| T13c | `skills.ts` (list, switch, create, import) | 3 | T6, T8 | trust | T16 |
| T13d | `rules.ts`, `hooks.ts` | 3 | T6, T8 | trust | T16 |
| T13e | `account.ts` | 3 | T8 | external | T16 |
| T10 | `session.ts` and the driver's accessors, hold and hook | 4 | T3 | concurrency, state | T16 (`index.ts`); driver hook wired by T14 |
| T14 | Launch: the hold reaches every Claude launch; `sessionIdle`, launch, teardown and restart wiring | 5 | T10, T11 | trust, state | `spawnClaudeOnHost` (`agents.ts:4523`); `orchestrator.ts` driver hooks (`:16189-16232`) |
| T16 | Composition, routes, policy | 5 | T9, T10, T11, T13a–e | trust | `server.ts` `routes:` |
| T17 | CLI | 5 | §3.13, §3.14 (its routes arrive in the same wave, T16) | trust | `src/cli/index.ts` switch |
| T18 | Webview API, store, view state | 4 | §3.13 | none | T19b, T20–T25 |
| T19a | Tabs primitive, shared fields, scope picker | 4 | — | none | T19b, T20–T24 |
| T19b | The manager window | 6 | T18, T19a, T20–T24 | state | T25 (`App.tsx`, same wave; the component takes no props and reads the store) |
| T20–T24 | The six tabs | 5 | T18, T19a | none | `ClaudeExtDialog` tab panes (T19b) |
| T25 | Entry points: run panel, app, settings, pickers | 6 | T18 | state | `App.tsx`, `RunPanel.tsx` |
| T26 | Registries for the new test files; e2e fixtures | 6 | the file names pinned in §5 | tests | CI |
| T27 | Docs, README, CLAUDE.md | 7 | all | none | — |
| T28 | Final gate, live checklist, pull-request text | 8 | all | none | — |

### T1 — Shared contract
**Owns:** `src/shared/claude-ext.ts`, `src/shared/claude-ext.test.ts`, `src/shared/claude-ext-parse.ts`, `src/shared/claude-ext-parse.test.ts`, `src/shared/tmux-choice-class.ts` and its test, `src/shared/types.ts`, `src/bun/claude-ext/types.ts`.
**Acceptance:**
- `managerSlashTarget(text)` — one row each, proven by a table test: `/mcp` → servers; `/mcp reconnect x` → servers, focus `x`, intent `reconnect`; `/mcp enable x`, `/mcp disable x`; `/plugin`, `/plugins` → plugins; `/plugin install a@b` → intent `install`, argument `a@b`; `/plugin marketplace add src`; `/skills`; `/permissions`, `/allowed-tools` → permissions; `/hooks`; `/status` → account; `/login` → account, intent `login`; `/reload-plugins` → intent `reload`; `/mcpx`, ` /mcp` after other text, `/model`, an empty string, a two-line message whose first line is `/mcp` → `null`.
- `redactMcpConfig`: header and environment values become `•••`; `https://u:p@h/x?k=v` → `https://h/x?k=•••`; `--api-key=abc` → `--api-key=•••`; `--token abc` → `--token •••`; a definition with none of these is returned equal. `scrubSecrets(text, values)` removes each given value from free text and applies the same argument rule. `HOOK_EVENTS` is the static hook event list of §3.10. The test asserts the secret string is absent from `JSON.stringify(result)`.
- `canonicalMcpDefinition` covers the whole entry: key order gives the same string; a changed argument, environment value, header or URL gives a different one, and so does any added key, known or not (`headersHelper`, `oauth`, `x`).
- `normalizeMcpUrl`: case of scheme and host, a trailing slash and a default port are ignored; the path is kept; the query and user-info are dropped, so a redacted and an unredacted copy of one address are equal.
- `parseClaudeMcpAddLine`: the five example lines of `claude mcp add --help` (F21) parse to definitions; `--scope`, `--transport`, `-e`, `-H`, `--` and quoted arguments are handled; `--web` yields a connector request; anything else returns an error naming the unknown part. `parseMcpJsonPaste` accepts one definition, `{"name": {…}}`, and a whole `{"mcpServers": {…}}`.
- `isClaudeLinkCard` / `claudeLinkCardUrl` match exactly what `buildLinkCard` writes (`claude-cards.ts:109-120`) and reject a trust card, a plan card and a URL that is not `http(s)`.
- `types.ts`: `AppEvent` gains `{type: "claude_ext_changed"; harnessId: string; taskId?: string}`; `AvailableCommand`, `AvailableExtension` and `EntrySource` are added here unchanged (their old copies are removed by T15 and T18).
- `src/bun/claude-ext/types.ts` holds exactly the declarations of §3.18 that belong to it (types and the `ExtError` class, no logic); `src/shared/claude-ext.ts` holds `ClaudeExtOp`, `ClaudeExtOpError`, `ExtErrorCode`, the row and overview types of §3.12 and §3.13, and `EXT_MIN_CLAUDE`.
- No identifier in these files contains `sessionKey`, and no test string uses `access_token` or `refresh_token` (§2.3); a redaction test uses `api_key` and `token`.

### T4 — Claude stub
**Owns:** `src/bun/fixtures/claude/claude-stub.ts`, `protocol.ts`, `index.ts`, new `ext-state.ts`, `ext-cli.ts`, `marketplace/**`, `claude-stub.test.ts`, `claude-stub-sdk.test.ts`, new `claude-stub-ext.test.ts`, and `scripts/test-ci.ts` if the new test file must be exclusive.
**Acceptance:** state lives in `$CLAUDE_CONFIG_DIR/.stub-ext.json` so a session and a separate `claude mcp …` process agree. The stub must obey these facts, each with a test of the stub itself: F1 (a plugin server sharing a connector's address is absent unless the connector is denied), F3, F4, F5, F6 (replace semantics, `--mcp-config` untouched), F7 (parents), F8, F9, F10 (`reload_plugins_busy`, `held` + `cache_impact`), F11, F12 (two processes), F13, F14 (off server refuses, stdio refuses, connector answers `callbackExpected: false`), F15 (a `CLAUDE_STUB_EXT_UNSUPPORTED=<subtypes>` knob answers "Unsupported control request subtype"), F16, F17, F19 (re-reads settings files on each listing), F20, F21 (`add-json -` reads stdin; a definition in an argument is **rejected** by the stub so a test cannot pass with the secret in argv), F22 (the exact JSON shapes), F23 (`shownCommand` with a hash; refuses without `--accept-command` or `-y`), F24 (`mcp login` exits non-zero without a terminal), F27 (strict starts only `--mcp-config` servers), F28 (the launch hold beats the repository's own enable list), F29 (a dynamic entry is used verbatim, and a `CLAUDE_STUB_EXT_CONNECT_MS` knob delays its answer), F30 (stdin is refused when `CLAUDECODE` is in the stub's environment), F31 (an existing name is refused; `--client-secret` reads `MCP_CLIENT_SECRET`). Subcommand dispatch runs before the stream-json check (`claude-stub.ts:171`). The sign-in address the stub returns is on `127.0.0.1` or `*.invalid`; a `CLAUDE_STUB_EXT_AUTH_DONE_MS` knob completes a pending sign-in. No identifier or string banned by `usage-sources.test.ts` appears. Existing stub tests still pass.

### T5 — Storage
**Owns:** `src/bun/migrations/105_claude_ext.sql`, `src/bun/migrations/index.ts`, `src/bun/db-core/ops/claude-ext.ts` and its test, `src/bun/db-core/ops/index.ts`, `src/bun/db-async.ts`, `src/bun/db.ts`, `src/bun/migrate.test.ts`, and the tests that pin the migration list: `src/bun/db-repositories.test.ts`, `db-task-prs.test.ts`, `task-revs-triggers.test.ts` (grep `104_message_authorship` under `src` for any other).
**Acceptance:** the schema of §3.16; `adoptTerminalApproval` inserts only when no row exists (two concurrent calls leave one row); `setApproval` replaces; `forgetHarness` removes that harness's seen rows; every op with more than one statement is `tx: true`; migrating a copy of a database at 104 succeeds and a second run is a no-op.

### T7 — Mirror
**Owns:** `src/shared/harness-mirror.ts` and its test, `src/bun/harness-mirror.ts`, the `src/bun/harness-mirror*.test.ts` files it needs.
**Acceptance:** `skillOverrides` is mirrored per name like `enabledPlugins`; `projects.<path>.disabledMcpServers` and `.enabledMcpServers` are mirrored per entry (a name the first account lists is added to each backup, a name it stops listing is removed only if the mirror added it, a backup-only name survives); provenance, backup and Restore cover the new keys; safe mode still skips `hooks` and `permissions`; `withAccountConfigLock(harnessId, fn)` is exported and is the same chain the mirror and Restore use. §7.2 rows "stack".

### T2 — Host transport
**Owns:** `src/bun/host/protocol.ts`, `protocol.test.ts`, `mode.ts`, `socket-server.ts`, `socket-server.test.ts`, `main.ts`, `client.ts`, `client.test.ts`, `src/bun/claude-sdk-options.ts`, `claude-sdk-options.test.ts`.
**Acceptance:** rules 1 to 6 of §3.3, each a test: a `request` writes no log record (the log's last sequence number is unchanged), is absent from `seen` (the same id sent twice runs twice), gets no `ack`; while a slow command holds the chain, a `request` is answered; a mode without `request` answers `unsupported`; a reply produced after the connection was replaced reaches the new connection; `HostClient.request` rejects with the three named errors (old host simulated by a server that answers `error {id}`; disconnect; timeout) and does not re-send after a reconnect; a reply for an unknown id is ignored. `ClaudeLaunch.settings` gains optional `disabledMcpjsonServers: string[]` and `deniedMcpServers: {serverName: string}[]`. `BuildClaudeLaunchInput` gains optional `extHold` (§3.18): `buildClaudeLaunch` maps `extHold.settings` into `ClaudeLaunch.settings` and `strict` into `extraArgs["strict-mcp-config"]`; an `AGETOR_CLAUDE_ARGS` that already sets it is kept; with no `extHold` the launch is byte-identical to today's. `HOST_PROTOCOL` stays 1. §7.4.

### T6 — Settings editor
**Owns:** `src/bun/claude-ext/settings-edit.ts`, `settings-files.ts` and their tests, `src/bun/hook-installer.ts` and its test (the path lock only).
**Acceptance:** the account lock arrives as the injected `AccountWrite` (§3.18), so the module imports neither the mirror nor `account-write.ts`. The eight steps and four targets of §3.10, each a test, plus: a file with unknown keys, comments-free JSON with 4-space indent and no final newline comes back byte-identical outside the edited entry; a file holding `permissions.deny` only gets `allow` created without touching `deny`; removing the last rule leaves an empty array, not a missing key; a duplicate `rule-add` is a no-op with no backup; a rule that fails `isValidPermissionEntry` (`src/shared/claude-permissions.ts:391`) is refused; a symbolic link at the `user` target is refused `ext-settings-symlink` with the disclaim switch on and with it off (the test sets and restores the switch); removing or updating an entry that is not there → `not-found`; undo of an edit that created the file deletes it; `withSettingsPathLock` is exported and `repairClaudeSettings` takes it, so a launch and an edit of the same local file never interleave; step 8 uses the task-directory helpers and a `coreSpawn` git child; the backup folder is 0700 and files 0600; the 21st backup removes the oldest; `undo` refuses when the file changed after the edit. Tests pin `HOME` and `CLAUDE_CONFIG_DIR` to temporary folders.

### T8 — Readers and the `claude` runner
**Owns:** `src/bun/claude-ext/config-read.ts`, `claude-cli.ts` and their tests; `src/bun/claude-trust.ts`, `claude-trust-launch-paths.test.ts`; new `src/bun/discovery/probe-cwd.ts`, and the one-line import change in `src/bun/usage/claude-usage.ts` and `src/bun/model-discovery.ts`; `scripts/test-ci.ts` if a new test file starts the stub.
**Acceptance:** `isClaudeTrusted(task)` gives the same answer as `ensureClaudeTrust`'s decision for a trusted, an untrusted, a partly trusted multi-repository and an unresolvable task, never writes a grant, and `claude-trust-launch-paths.test.ts` fails when `claude-ext/` decides trust any other way. `extProbeCwd()` is the one copy of the neutral folder, used by the two existing callers too. `resolveRepoRoots` returns the worktree root and the main checkout for a worktree, the same path twice for a plain checkout, and `null` outside a repository or on a git error. `readStoredServer` returns a stored entry with its secrets, for the edit merge only. `readProjectMcpChain(cwd)`: the four outcomes per file of §3.6 step 1, a chain of three folders, and a retry that succeeds; it never calls an in-process `stat`, `readFile` or `realpath` on those paths (asserted by running with the disclaim switch on and a spy). `readClaudeOwnApprovals` reads the three places of §3.7 and treats a git-tracked `settings.local.json` as absent. `readPluginServersOnDisk` lists enabled plugins' servers with their addresses. `ClaudeCli.run`: the definition is on stdin and absent from `argv` (asserted against the stub's argv record); with `CLAUDECODE=1` and `CLAUDE_CODE_ENTRYPOINT=cli` in the test's own environment the child sees neither (F30) but still sees `CLAUDE_CONFIG_DIR`; exit code and `outcome: "failed"` both mean failure; pretty-printed and single-line JSON both parse; `message` has every value of `secrets` removed; stderr is never logged; a 120 s bound ends the child through `endVerified`; the folder rule of §3.9 (not trusted → the neutral folder). A file over 1 MB in the chain gives `unknown`.

### T15 — Discovery
**Owns:** `src/bun/commands.ts`, `src/bun/commands.test.ts`.
**Acceptance:** for a worktree task, a server stored under the source repository's key in `.claude.json` is listed (key from `resolveTrustKey`; when that lookup fails, today's keys are used); a plugin installed with scope `local` for the source repository is listed; `enabledPlugins` in `.claude.json` is honoured; the row types are imported from `src/shared/types.ts` and re-exported so `src/cli/api-client.ts:53` still compiles.

### T3 — Host ops, SDK mode, child
**Owns:** `src/bun/host/claude-ext-ops.ts`, `claude-ext-ops.test.ts`, `claude-sdk-mode.ts`, `claude-sdk-mode.test.ts`, new `claude-ext-session.ts`, `claude-ext-session.test.ts`, `host/main.ts` (the `ext-session` dispatch only), `host/claude-usage.ts` (exporting `spawnThroughCore`, nothing else), `scripts/test-ci.ts` (its own new exclusive file).
**Acceptance:** every row of §3.4 against a fake `Query`; a missing method and an "Unsupported control request subtype" error both give `unsupported`; `reload_plugins_busy` gives `busy`; no reply contains a header or environment value (a fake status with secrets, asserted absent); `dynamic-add` A then B → the second `setMcpServers` call carries A and B; `dynamic-remove` A → it carries B; two `dynamic-add` calls sent together both end in the set (rule 7 of §3.3: one at a time, in arrival order); a failed connect keeps the entry and answers `{connected: false, error}`; `capabilities.dynamic` lists names with fingerprints and never a definition. `buildSdkOptions` copies `disabledMcpjsonServers` and `deniedMcpServers` and nothing else new. `request` on a finished or stopping session answers `no-session`; it does not run on the command chain. `claude-ext-session.ts`: against the stub, the first line configures it, ops answer, stdin EOF exits 0, a bad line answers an error and keeps going, hooks are off, nothing is persisted; it spawns only through `coreSpawn` and reads no `AGETOR_*` variable. `capabilities` reports the launch hold and the dynamic names (§3.4). A static test fails when one of the SDK method names of §3.4 appears in `src/bun/host` outside `claude-ext-ops.ts` (§7.0 invariant 3); `applyFlagSettings` is left out of that list, because the effort setting already calls it (`claude-sdk-mode.ts:833`). The child ends its `claude` with `killOwnChild`, never `.kill(` (§2.3). The test file pins `HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `AGETOR_DATA_DIR` and is in `EXCLUSIVE_FILES`. §7.3, §7.4.

### T9 — Account writes, propagation, notices
**Owns:** `src/bun/claude-ext/account-write.ts`, `propagate.ts`, `notices.ts` and their tests.
**Acceptance:** `withAccountWrite`: an unstacked account writes itself; a backup redirects to the first member; `fn` receives `{writeAccount, members, mirrorsSettings}`; the mirror runs after the lock is released and once per call; a failing `fn` runs no mirror; `mirrorsSettings` is false for a safe-mode stack. §7.2, every row. `propagate`: every row of the §3.11 table with fake sessions (idle → applied now; busy → stale, applied on `sessionIdle`; `held` → stale and counted, "Apply now" reloads without the hold, "From the next session" clears; `approval` calls `reconcileSession` for every live session and never during an open turn; a session held from release by a sign-in but with no open turn is caught up at once (`turnOpen`, not `isIdle`); a session of another account is untouched for `auth`; a session of another repository is untouched for `toggle`); `guardSession` runs before every reload; after a core restart every session is stale for `config` and `approval` (fix round 1 removed `resetForCoreStart()`: a session first seen by this core is marked, `propagate.ts`); `afterChange` runs after the mirror, never inside the account lock; one failing session does not stop the others. `notices`: every row of §7.5 and every field of §3.12's overview; the event is sent with `broadcastAppEvent` and only when the overview's JSON changes; a test fails if `notices.ts` imports `publishGlobalEvent`; `sessionLaunched` does one status read 5 s later (clock injected) and none if the session ended; `noteStatus` writes seen-rows, calls `Census.noteLiveStatus` and records hold violations.

### T11 — Approvals, launch hold, census
**Owns:** `src/bun/claude-ext/approvals.ts`, `launch-hold.ts`, `census.ts` and their tests.
**Acceptance:** the six rows of §3.7 `classify` (rejected in Claude's record wins over approved); `fileKey` for a folder in the worktree, in a subfolder, above the repository and outside any repository, and a failed lookup → pending; the steps 0 to 6 of §3.6 for each `census` value, including: a name defined in two folders is held when either definition is not approved; `unknown` → strict; held and `claudeVersion` `2.1.347` or `null` → strict; nothing held and an old version → not strict; census missing → one census, stored; census fails or exceeds 8 s → empty deny-list, nothing stored, the launch proceeds; no enabled plugin declares a server → an empty census is stored and no child starts; two concurrent calls for one harness run one census; the kill switch (step 0) for each of its four spellings; an exception thrown by any dependency → `{strict: true, reason: "error"}`. `approve` with a stale fingerprint → `ext-changed`, with an unknown folder → `not-found`; approve then a changed definition → `pending-changed`; a key added to an approved entry → `pending-changed`; a terminal approval adopted, then changed → `pending-changed` (not re-adopted). `reconcileSession`, one test per step of §3.7: a rejected or vanished dynamic entry is removed; a name defined in two files is never sent live even with both approved; an entry holding `${` is never sent live; a wanted name is added when `userAsked`, or when the session has no finished turn, and otherwise counts as waiting; an entry in the host's set but absent from the status is added again; nothing is sent while a turn is open; run twice it sends nothing the second time. `guardSession` sends the formula of §3.7, and nothing with the kill switch off. `guardedReconnect` and `mayEnable` refuse a chain-defined name whose entry is not approved and pass a user-scope or plugin server through. Census: one address match → hidden, also when the two differ only in their query; no match → `unidentified`; a stored pick is used; no suppressed server → nothing denied; `run` uses `ExtSessions.census` and closes it; `noteLiveStatus` adds a duplicate seen on a live session (a project-scope plugin included), returns true once, and never removes an entry. §7.1.

### T13a — Servers
**Owns:** `src/bun/claude-ext/servers.ts` and its test.
**Acceptance:** `list` merges live rows with held, rejected, changed and hidden rows, each with `scope`, `source`, `actions` (the allowed actions per row: a `plugin`, `claudeai` or `managed` row has no edit or remove; the pipeline's own server is listed as "Pipeline step tools" with no action); add from a definition, JSON and a line, for each scope, goes through `add-json -`; add in scope `local` or `project` outside a single-repository trusted task → `ext-not-trusted` / `invalid`; edit removes then adds and restores the old entry when the add fails; remove; toggle (→ `afterChange toggle`); reconnect only through `guardedReconnect`; switching on only when `mayEnable`; on/off refused at account scope (`invalid`) and, on a backup account of a stack, applied to the first account too (§3.11); a held row offers approve and reject only, and a parent folder's or a plugin's server has no edit or remove; an edit that sends `•••` or omits a secret field keeps the stored value; the callback route submits and then calls `guardedReconnect`; sign-in start on an off server → `ext-server-off`; sign-in start holds the session from release (`holdOpen`) and clears the hold on `connected`, on cancel and after ten minutes (that timer lives here, in the core); callback; sign-out; connector add falls back to the link when the command fails; a session without the sign-in methods → `ext-signin-unsupported`. Every change calls `afterChange` once.

### T13b — Plugins
**Owns:** `src/bun/claude-ext/plugins.ts` and its test.
**Acceptance:** list returns installed, available and marketplaces from the `--json` shapes of F22; install with no command → installed; install that reports `shownCommand` → `ext-confirm-command` carrying the command and hash, and the second call with `acceptCommand` passes `--accept-command <hash>`; `-y` is never passed; a changed hash is reported again; update, enable, disable and uninstall with the scope the plugin is installed in; options (values on stdin, sensitive values never echoed back); details; a confirm answer whose shape is not the one F23 describes → `ext-claude-failed` with Claude's message; marketplace add, remove, update; a failed command returns Claude's message through `ext-claude-failed`; every change runs under `withAccountWrite` and calls `afterChange config`, then `Census.scheduleRefresh`.

### T13c — Skills
**Owns:** `src/bun/claude-ext/skills.ts` and its test; `src/bun/task-dir-fs.ts` and its test (one new helper, `copyTreeIntoTaskDir`, run in a disclaimed child like its siblings).
**Acceptance:** list from the `skills` op; with no session, user skills from the account folder (no-follow) and project skills from discovery's existing project-tree read (`listAgentCapabilities`), never an in-process walk of the worktree; state → `skill-state` edit (four states; `on` removes the entry); create writes `<name>/SKILL.md` (name restricted to `[a-z0-9-]`, refuses an existing skill) in the account's `skills` folder or the worktree's `.claude/skills`; import preview from a folder (path gated) or a Git address (`git clone --depth 1` into a temporary folder under the data folder, through `coreSpawn`) lists every file with its size and marks executables and scripts; the preview copies the files into a snapshot under the data folder, and import copies from that snapshot (into the account folder directly, into a worktree through `copyTreeIntoTaskDir`), so what is installed is what was listed; it refuses a preview older than ten minutes, a path escaping the skill folder, a symlink, and a Git address that carries a user name or password; plugin and managed skills are read-only; create and import call `afterChange skills`.

### T13d — Rules and hooks
**Owns:** `src/bun/claude-ext/rules.ts`, `hooks.ts` and their tests.
**Acceptance:** rules list with `source` and the file's path; add and remove map to typed edits on the right target; a managed or plugin rule cannot be removed; folders listed from the files (F16); hooks listed from the files plus read-only session rows; add, update, remove as typed edits; a hook event not in the catalog is refused; every success returns `backupId`; on a stack in safe mode the edit is written to the write account only and the answer carries `mirrored: false` (§7.2); an entry found only in the worktree's local file is listed with that file's path and removed there (`local-worktree`); the hook event list falls back to `HOOK_EVENTS` when no session gives one.

### T13e — Account
**Owns:** `src/bun/claude-ext/account.ts` and its test.
**Acceptance:** `get` returns the status sections, account info and the stack view (members, the write account, per member the servers never connected there); it always uses `ExtSessions.accountChild`, also from a task; sign-in start returns both addresses, holds the child open and awaits `login-wait` in the background; `code` completes a manual sign-in; the end sets `signIn` to `done` or `failed`, calls `Notices.changed`, and sets `restart: "signed-in"` for that account's sessions started before; missing methods → `ext-signin-unsupported` with `terminal: true`.

### T10 — Sessions and driver
**Owns:** `src/bun/claude-ext/session.ts` and its test (`scripts/test-ci.ts` if it starts a real child), `src/bun/claude-sdk-driver.ts`, the `src/bun/claude-sdk-driver*.test.ts` files it needs, `src/bun/no-time-limits.test.ts` only if a timer is unavoidable.
**Acceptance:** the six rows of §3.5, each child started with the hold of its own folder (`census: "stored"`); `census()` starts a separate child with no deny-list; `accountChild`; `closeForTask` and `closeForHarness`; `HostUnsupportedError` → `ext-unsupported`; `HostRequestLostError` on a read is retried once with a new id, on a change it is reported; one child per `(harness, cwd)`, reused; closed after two idle minutes (clock injected), kept during a sign-in, all closed on quit; a child that dies answers `ext-no-session` and the next call starts a new one. Driver: `sdkExtRequest(taskId, op, args, opts)`; `liveSdkSessionsView()` with `turnOpen` and `finishedTurns`; `setSdkExtBusy(taskId, until)` makes `isIdle()` false until the time passes, and both setting and clearing it run `noteIdle()` and `reviewIdleSessions()`: a session whose release became due while it was held is released when the hold is cleared, and one that went idle while held is a candidate afterwards (the driver gets no timer); `parkedAsksOf` / `answerParkedAsk`; the `sessionIdle` hook fires on running → idle, after an attach and after a replay; the spawn arguments carry `extHold` into `launchOptions`. `DRIVER_TIMERS` is unchanged. §7.3.

### T14 — Launch
**Owns:** `src/bun/agents.ts`, `src/bun/agents.test.ts`, `src/bun/orchestrator.ts` and the orchestrator test files it needs.
**Acceptance:** `spawnClaudeOnHost` calls `claudeExtLaunchHold({…, census: "run"})` once per launch, after the trust assertion, and passes the result as `extHold`; a `strict` result with reason `error` is logged to `core.log` without any server definition. The five paths of §2.1 (first start, resumed session, swap continuation, the launch after `dropSession`, boot relaunch) all pass through it (a test per caller, or one test that fails when `spawnClaudeSdk` is reached with no `extHold`). The driver's `sessionIdle` is wired to `claudeExtSessionIdle`; each launch calls `claudeExtSessionLaunched`; `endHostsOfTask` first awaits `claudeExtCloseForTask`, so delete and archive never remove a worktree a child still stands in; `restartClaudeSession(taskId)` refuses while a run is open and otherwise calls `dropSession`. §7.1.

### T16 — Composition, routes, policy
**Owns:** `src/bun/claude-ext/index.ts`, `routes.ts`, `routes.test.ts`, `src/bun/server.ts`, `src/bun/route-policy.ts`, `src/bun/route-policy.test.ts`.
**Acceptance:** every key and method of §3.13 exists in `server.ts` and `ROUTE_POLICY`, as `CLI` with `remote: "none"`; `/claude-ext/skills/import/preview` declares `pathParams: BODY_PATH`, and the three routes that take `folder` or `source` declare `pathParamsExempt` with the reason of §3.13; the response budget: a slow fake answers `202 {pending, jobId}` within 1.5 s and `GET /claude-ext/jobs/:id` returns the result, then `not-found` after ten minutes (clock injected); `HostRequestLostError` and `HostRequestTimeoutError` → `ext-not-confirmed`, `HostUnsupportedError` → `ext-unsupported`, an `unsupported` op → `ext-cli-too-old` (or `ext-signin-unsupported` for a sign-in op); a phone caller gets `403 not-remote` and a step token `401`; scope validation (none, both, unknown task, non-Claude task → `invalid`); routes that write into an account call `gateStackMemberRoots`; `claudeExt:` preferences are hidden and refused; deleting a harness calls `forgetHarness` and removes its census; no response body holds a header or environment value; an error from a child is escaped and carries no stdout. The pinned lists in `route-policy.test.ts` are updated and no segment ends in `permission(s)`. `index.ts` builds its services on the first call; a test imports `agents.ts` first and then `claude-ext/index.ts`, and the reverse, and both orders work. A static test fails when `atomicWriteFile`, `writeTaskDirFileAtomic` or `coreSpawn` appears in `src/bun/claude-ext` outside `settings-edit.ts`, `settings-files.ts`, `config-read.ts` (git), `skills.ts` (the skill copy and its git clone), `claude-cli.ts` and `session.ts` (§7.0 invariant 4). The kill switch is logged once, the first time `holdSwitchedOff()` is true; no boot or quit file is touched. The `/claude-ext/session/restart` delegate calls `restartClaudeSession` (§3.18).

### T17 — CLI
**Owns:** `src/cli/commands/claude-ext.ts` and its test, `src/cli/index.ts`, `src/cli/usage.ts`, `src/cli/usage.test.ts`, `src/cli/api-client.ts`.
**Acceptance:** every verb of §3.14 reaches its route; `mcp add` given `-H`, `--header`, `-e` or `--env` refuses and names `add --line -`; a `pending` answer is followed through its job; each confirming verb prints the same facts as the app and asks; `--yes` skips; no terminal and no `--yes` refuses with exit 1; `--json` prints the route's body; `add-json <name> -` reads stdin; a server name containing an escape sequence is printed escaped; `login` waits until `connected` or Ctrl+C and honours `--no-wait`; `USAGE` has a block per command.

### T18 — Webview API, store, view state
**Owns:** `src/mainview/lib/api.ts`, `lib/claude-ext-store.ts`, `lib/claude-ext-view.ts` and their tests.
**Acceptance:** one `api` method per route of §3.13; the duplicated row types are replaced by the shared ones; the store's `open`, `close`, `publish`, `version` and `jobs`; one poll and one action in flight, a second is queued; an overview is refetched at most once per event; no identifier contains `sessionKey`; `claude-ext-view.ts` is pure: status → tone and label (connected → success, needs sign-in → warning, failed → danger, pending → muted, off → muted, held → warning, hidden → muted), the badge rule of §3.15, the allowed scopes for a task, a multi-repository task and an account, and the confirm text for each intent.

### T19a — Tabs, fields, scope picker
**Owns:** `src/mainview/components/ui/tabs.tsx` and its test, `components/claude-ext/fields.tsx`, `ScopePicker.tsx`, their tests, `src/mainview/dictation-fields.test.ts`.
**Acceptance:** `Tabs` is a `role="tablist"` with arrow-key movement and `aria-selected`; `ScopePicker` is a `SegmentedControl` with "All my projects" preselected and the other two only when the view model allows them; the three field wrappers (`ExtTextField`, `ExtCodeField`, `ExtSecretField`) are the only raw `Input` / `Textarea` in `components/claude-ext/`, each renders a `Field` + `FieldLabel htmlFor`, none passes `dictate`, and `dictation-fields.test.ts` lists the three once in its exclusions with the reason "configuration values".

### T19b — The manager window
**Owns:** `src/mainview/components/claude-ext/ClaudeExtDialog.tsx`, `ScopeHeader.tsx` and their tests.
**Acceptance:** the window matches `SettingsDialog`'s sizes, closes on Escape only when no popover inside is open, restores focus, renders `data-testid="claude-ext-dialog"` and one `claude-ext-tab-<name>` per tab; it takes no props and reads `lib/claude-ext-store.ts`; opening with `{tab, focus, intent}` selects the tab and hands the intent to it; opening for another scope while open replaces the content and drops the old intent; the polling skips a tick while a request is in flight and stops when closed; the header names the task or the account with its email, and for a stacked account the "changes are made on" line; a `supported: false` overview shows "Restart session to manage" instead of the tabs' actions.

### T20 — Servers tab
**Owns:** `components/claude-ext/ServersTab.tsx`, `ServerForm.tsx`, `ServerPasteForm.tsx`, `ProjectServersSection.tsx`, `SignInFlow.tsx` and their tests.
**Acceptance:** rows grouped by source with status, tool count and actions from the view model; a hidden connector row gives the reason; a pending project server shows the folder and the entry as written in the file, with Approve / Reject; a changed one says so; a row with `liveConnect: false` says it loads after "Restart session"; approving while a turn runs says "connects when this turn ends"; on a session with a conversation the confirmation says the next message re-reads the conversation at full price; sign-in shows "Open in browser", "Copy link" and the account's email, handles a refused open (headless) by leaving the link, then follows the status to `connected`; for `callbackExpected: false` it shows "I finished" (→ reconnect) and, if still not connected, "Reload" then "Restart session"; an intent from a slash command pre-fills a confirmation and never acts by itself; the on/off switch's label says it applies to this repository on this account everywhere; a `strict` session shows the reason banner.

### T21 — Plugins tab
**Owns:** `components/claude-ext/PluginsTab.tsx`, `MarketplacesSection.tsx`, `PluginInstallConfirm.tsx`, `PluginOptionsForm.tsx` and their tests.
**Acceptance:** search over installed and available; the install confirmation shows source, contents (from details) and, on `ext-confirm-command`, the command in a code block before a second explicit confirm; adding a marketplace shows its address and asks; `ext-held` shows "Apply now" / "From the next session" (`/claude-ext/session/apply`); a `pending` install shows progress and its result when the job ends; sensitive options use `ExtSecretField` and are never pre-filled.

### T22 — Skills tab
**Owns:** `components/claude-ext/SkillsTab.tsx`, `SkillCreateForm.tsx`, `SkillImportFlow.tsx` and their tests.
**Acceptance:** each row shows source and a three-way `SegmentedControl` (On / Only me / Off) with `name-only` shown as its own label when present; Open reveals the folder; the import flow shows the file list from the preview and asks before copying.

### T23 — Permissions and Hooks tabs
**Owns:** `components/claude-ext/PermissionsTab.tsx`, `HooksTab.tsx`, `HookForm.tsx`, `RuleForm.tsx` and their tests.
**Acceptance:** rules grouped allow / ask / deny with the file each comes from; read-only rows have no remove; every success toast offers Undo; the hook form's event list comes from the catalog and shows the matcher field only when the event supports one; an `ext-settings-unparsable` or `ext-settings-symlink` answer names the file and offers to reveal it; `mirrored: false` shows "kept on `<first account>`; this stack does not copy rules and hooks".

### T24 — Account tab
**Owns:** `components/claude-ext/AccountTab.tsx`, `StackStrip.tsx` and their tests.
**Acceptance:** the status sections render as given; Sign in opens the automatic address, offers Copy link and a code box; `ext-signin-unsupported` offers "Open a terminal on this account" (`api.openHarnessTerminal`); the stack strip lists the accounts and which still need a sign-in, with "Check" per account.

### T25 — Entry points
**Owns:** `src/mainview/components/kanban/RunPanel.tsx`, new `ClaudeExtNotice.tsx` and its test, `src/mainview/App.tsx`, `components/kanban/PromptComposer.tsx`, `ExtensionPicker.tsx`, `SkillsPicker.tsx`, `MessageSegments.tsx`, `components/settings/SettingsDialog.tsx`, `HarnessesPage.tsx`, `HarnessAccountRow.tsx`, the existing tests of those files it must update, `e2e/run-panel-header.spec.ts`.
**Acceptance:** the header button exists only for `claude-code` tasks, is icon-only with a static `aria-label`, and shows the badge of §3.15; `interceptManagerSlash` runs before the `canSend` branch and before `sendNow`'s gates, clears the box, sends nothing and saves nothing to the backlog, on a never-run task too; a non-Claude task sends the text as today; the manager rows appear in the slash list for a Claude task only and not in New Task; the notice lists pending project servers, attention servers and parked requests with their actions, and "Restart session" with the sentence "This ends the running Claude process and its background commands. The conversation continues with your next message."; `/reload-plugins` opens the manager with the reload confirmation and reloads only when confirmed; the link card has Open and Copy; the command chip and the "Command output" bubble of an earlier `/mcp`-family message have an "Open" action; per-task state added to `RunPanelBody` has a line in the `[task.id]` reset effect and keyed children carry their component's name; `App.tsx` forwards the event and renders the dialog once; the pickers refresh on `version`; the Extensions button opens the manager for that account above Settings.

### T26 — Registries
**Owns:** `scripts/test-ci.ts`, `scripts/test-ci.test.ts`, `e2e/fixtures.ts`, `e2e/host-e2e-util.ts`.
**Acceptance:** every new file that drives a real host or the stub as an agent (§5) is in `EXCLUSIVE_FILES` with a `FILE_WEIGHTS_S` entry and fits three times inside its limit; the e2e fixtures can seed the stub's state file and a `.mcp.json`.

### T27 — Docs
**Owns:** new `docs/architecture/claude-extensions.md`; `docs/architecture/harness-claude-code.md`, `agent-host.md`, `security.md`, `harness-stacks.md`, `prompt-composer.md`, `run-panel.md`, `testing-seams.md`, `persistence.md`, `docs/architecture/README.md`, `CLAUDE.md`, `README.md`, and this plan's `Status`.
**Acceptance:** the new doc is the subsystem's contract (§3 of this plan, as built) and has a Topic-map row; `harness-claude-code.md:65` names the slash exception; `agent-host.md` lists ten command types, the `reply` frame and the `ext-session` child; `security.md` states the approval record, what it does and does not protect against, that the CLI token can approve and change permission rules by owner decision, the settings-file edits and their backups, and that secrets travel on stdin; `README.md:33` reads that Agetor changes Claude's configuration only when the user asks, and `:54` no longer says `/` completes MCP servers and plugins; `CLAUDE.md` gains two rules, worded to be true ("only `host/claude-ext-ops.ts` calls the SDK's MCP, plugin, skill, rule, hook, status and sign-in methods"; "Claude's settings files are written only by `claude-ext/settings-edit.ts` and, for its own hook entries, `hook-installer.ts`, under one path lock") and the kill switch in its environment list; `docs/architecture/task-lifecycle.md` says a task's manager child is closed before its hosts; every statement is checked against the final diff.

### T28 — Final gate
**Owns:** the pull-request description; nothing in the tree.
**Acceptance:** after the last edit: `bun run check`, the e2e list of §5, `bun run test:win`'s host files on a Windows runner or the recorded skips; the case ledger has a test name on every row; the live checklist (§5) is handed to the owner; the pull-request text lists the owner's overrides (D4, D11, D15, D18, D22), the planner's addition K16, and the open assumptions of §8.

## 5. Work breakdown — test tasks

Unit tests are owned by the implementation tasks (§4). The tasks below are the assembled-flow, boundary and end-to-end tests. Every test here must be shown red against a broken copy of the behaviour it pins (the task's report names the break it used). Every "nothing is sent / shown / written" check first waits for a positive signal named in the case. Every file that starts a process pins `HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `AGETOR_DATA_DIR` to temporary folders at the top level of the file, unsets inherited `CLAUDE*` variables, and ends only pids it started, through `endVerified`. A missing stub or host binary fails the run; it never skips.

| ID | Layer | Covers | Owned files | Acceptance |
| --- | --- | --- | --- | --- |
| TI1 | integration (real host + stub) | C1, C15; T2, T3, T10, T13a | `src/bun/claude-ext/it-live-session.test.ts` | ledger rows I1.* |
| TI2 | integration (real host + stub) | C4, C5; T11, T14 | `src/bun/claude-ext/it-launch.test.ts` | ledger rows I2.* |
| TI3 | integration (routes + real `ext-session` child + the stub's subcommands) | C2, C6–C11; T3, T6, T8, T13a–e, T16 | `src/bun/claude-ext/it-account.test.ts` | ledger rows I3.* |
| TI4 | integration (two real hosts, a stack) | C12, C14; T7, T9, T10 | `src/bun/claude-ext/it-propagate.test.ts` | ledger rows I4.* |
| TI5 | integration (the CLI against an in-process API server) | C13; T17 | `src/cli/commands/claude-ext.it.test.ts` | ledger rows I5.* |
| TI6 | integration (secrets and run-time text) | §7 invariant 5; T8, T13a, T16 | `src/bun/claude-ext/it-secrets.test.ts` | ledger row I6.1 |
| TL1 | live, scripted, run by an agent, **in wave 1** | the facts of §2.2 on the installed `claude`, and the stub against the same script | `scripts/claude-ext-facts.ts` | ledger rows LF* |
| TE1 | e2e | C1, C5, C14 | `e2e/claude-ext-task.spec.ts` | ledger rows E1.* |
| TE2 | e2e | C2, C7–C11 | `e2e/claude-ext-account.spec.ts` | ledger rows E2.* |
| TE3 | e2e | C3 | `e2e/claude-ext-slash.spec.ts` | ledger rows E3.* |
| TE4 | e2e | layout | `e2e/claude-ext-layout.spec.ts` | ledger rows E4.* |

**Time budget.** TI1–TI4 and TI6 start real hosts and wait on real timers only for process start (the idle and sign-in clocks are injected). Expected 20 to 60 s each; each must fit three times inside the limit `scripts/test-ci.ts` gives an exclusive file, and each gets a `FILE_WEIGHTS_S` entry (T26). TI5 starts no daemon: it calls the command functions against a server started in the test, because the daemon-spawning CLI tests are the ones that stall under load.

**TL1** is a script, not a `bun test` file, so no test reaches a real `claude`. `bun scripts/claude-ext-facts.ts --bin <path>` creates a temporary profile and repository, sets `ANTHROPIC_BASE_URL` to a local address the script itself serves (it answers nothing, so a "turn" stays open without a model), runs each case and prints pass, fail or "differs" per fact. It never reads the user's real profile, never signs in and never sends a prompt to a model. Run once against the installed `claude` and once with `--bin` pointing at the stub; the second run is how the stub is held to the facts. It is written and run in wave 1, before anything is built on those facts: each result is written into §2.2 and the ledger, and a case that differs from §2.2, or a "not measured" case that comes out against the design, stops the build at that barrier with the fallback §8 names for it. The script removes inherited `CLAUDE*` variables (F30), uses no identifier banned by §2.3, and ends only the processes it started.

**E2e applies** to the task flow, the account flow, the slash commands and the layout. **Run recipe:**

```bash
export PATH="$HOME/.nvm/versions/node/v24.22.3/bin:$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:$PATH"
env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT caffeinate -i -s \
  bun node_modules/@playwright/test/cli.js test \
  e2e/claude-ext-task.spec.ts e2e/claude-ext-account.spec.ts e2e/claude-ext-slash.spec.ts \
  e2e/claude-ext-layout.spec.ts e2e/run-panel-header.spec.ts e2e/task-card-bounds.spec.ts
```

The specs use `backendEnv: {AGETOR_E2E_AGENT_HOST: "1", AGETOR_E2E_HARNESS_SEAMS: "1"}` (a real host on the Claude stub), the fixture's own data folder and a temporary `CLAUDE_CONFIG_DIR` seeded through `e2e/fixtures.ts` (T26). One Playwright run at a time; CI's worker count; Chromium and WebKit projects. No credential is needed. The backend is headless, so "Open in browser" answers 501 and the test asserts the link stays on screen (that is also the product's behaviour on a headless core).

### Case ledger

| Case | Task | Test name or live result |
| --- | --- | --- |
| I1.1 A live task session lists the stub's servers; no row holds a header or environment value | TI1 | pass: `src/bun/claude-ext/it-live-session.test.ts`, the test named `I1.1` |
| I1.2 Off → status `disabled`; on → `connected`; the stub's `.claude.json` holds the repository-keyed entry | TI1 | pass: `src/bun/claude-ext/it-live-session.test.ts`, the test named `I1.2` |
| I1.3 Reconnect of a failed server → `connected` | TI1 | pass: `src/bun/claude-ext/it-live-session.test.ts`, the test named `I1.3` |
| I1.4 Sign-in: start returns an address, the stub completes it, the row is `connected` with the same host pid, and a seen-row exists | TI1 | pass: `src/bun/claude-ext/it-live-session.test.ts`, the test named `I1.4` |
| I1.5 Sign-in on a server that is off → `ext-server-off`; on a stdio server → Claude's message | TI1 | pass: `src/bun/claude-ext/it-live-session.test.ts`, the test named `I1.5` |
| I1.6 Sign-out → `needs-auth` | TI1 | pass: `src/bun/claude-ext/it-live-session.test.ts`, the test named `I1.6` |
| I1.7 While the stub holds a turn open: status and on/off answer; the guarded reload answers `ext-busy`; an approve answers "connects when the turn ends" and connects at the turn's end | TI1 | pass: `src/bun/claude-ext/it-live-session.test.ts`, the test named `I1.7` |
| I1.8 A session with a sign-in open is not released when the idle clock passes; it is released after the sign-in finishes or ten minutes pass | TI1 | pass: `src/bun/claude-ext/it-live-session.test.ts`, the test named `I1.8` |
| I1.9 `CLAUDE_STUB_EXT_UNSUPPORTED` for the sign-in requests → `ext-signin-unsupported`; for every request → `ext-cli-too-old`; a host with no `request` (simulated at the socket) → `ext-unsupported`; nothing hangs | TI1 | pass: `src/bun/claude-ext/it-live-session.test.ts`, the test named `I1.9` |
| I1.10 After twenty requests the host log's last sequence number is unchanged and the log holds no reply | TI1 | pass: `src/bun/claude-ext/it-live-session.test.ts`, the test named `I1.10` |
| I1.11 Drop the core's connection and attach a new client: requests answer, the approved dynamic servers are still connected, `capabilities` reports the launch hold | TI1 | pass: `src/bun/claude-ext/it-live-session.test.ts`, the test named `I1.11` |
| I1.12 An MCP request that arrives with no open run is in `overview.asks`; answering it reaches the stub | TI1 | pass: `src/bun/claude-ext/it-live-session.test.ts`, the test named `I1.12` |
| I1.13 Two approvals sent together both end connected; a reject removes a server that was connected live; an approve made during a turn, followed by a core restart, still connects at the next idle | TI1 | pass: `src/bun/claude-ext/it-live-session.test.ts`, the test named `I1.13` |
| I2.1 An unapproved `.mcp.json` server is absent from the stub's started-servers record; the task starts; `overview.pending` names it with the command it would run | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.1` |
| I2.2 Approve → connected on the same host pid; the next launch loads it as a project server | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.2` |
| I2.3 The definition changes after approval → the next launch holds it as `pending-changed`; a reconnect on the old session is refused `ext-changed` | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.3` |
| I2.4 Reject → still held; no pending notice | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.4` |
| I2.5 A `.mcp.json` in a parent folder is held too | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.5` |
| I2.6 An unreadable `.mcp.json` → a strict launch: no MCP server starts except a pipeline step's own; `overview.strict` is set | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.6` |
| I2.7 The stub reports version 2.1.300: with a pending server the launch is strict; with none it is normal | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.7` |
| I2.8 A plugin server and a connector share an address: the launch carries the connector in `deniedMcpServers`, the plugin server is `connected`, the connector is listed as hidden with the reason | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.8` |
| I2.9 The census fails → the launch proceeds with no deny-list and nothing is stored; the next launch tries again | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.9` |
| I2.10 No enabled plugin declares a server → no census child is started (spawn count is 0) | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.10` |
| I2.11 The hold is present on: a first start, a follow-up after an idle release, "Restart session", a stack swap continuation, and a boot relaunch of a message the host never took | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.11` |
| I2.12 A terminal approval in `.claude.json` is adopted once; a git-tracked `settings.local.json` and the repository's own `.claude/settings.json` are not honoured | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.12` |
| I2.13 A server added to `.mcp.json` after launch is not started by the guarded reload; a plain SDK reload in the same stub does start it (the red case) | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.13` |
| I2.14 `AGETOR_CLAUDE_EXT_HOLD=0` → no hold at launch and none before a reload; the overview says the hold is off | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.14` |
| I2.15 A `.mcp.json` planted above the neutral folder is not started by a census, nor by an account's manager child | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.15` |
| I2.16 One name in the repository's root and in a subfolder: approving one keeps it held; approving both loads it from the next launch, and it is never connected live | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.16` |
| I2.17 A key added to an approved entry (`headersHelper`) → `pending-changed`, and the next launch holds it | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.17` |
| I2.18 An approved entry that uses `${VAR}` is not connected live; the overview says `restart: "load-approved"`; after "Restart session" it runs with the variable expanded | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.18` |
| I2.19 With a changed definition waiting: a sign-in finishing in another session, a sign-in callback, a manager reconnect and off-then-on all leave the old copy running and answer `ext-changed` | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.19` |
| I2.20 A live session whose status lacks an enabled plugin's server while a connector with the same address is present adds it to the census and sets `restart: "duplicate-found"`; the next launch denies the connector | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.20` |
| I2.21 A repository whose own settings enable every project server is still held (F28) | TI2 | pass: `src/bun/claude-ext/it-launch.test.ts`, the test named `I2.21` |
| I3.1 `?harness=` is served by one child; a second request reuses it; it closes after the idle clock; killing it makes the next request start a new one | TI3 | pass: `src/bun/claude-ext/it-account.test.ts`, the test named `I3.1` |
| I3.2 Add from a form, from JSON and from a line, with a secret header: the stub's argv record holds no secret; the row is listed redacted | TI3 | pass: `src/bun/claude-ext/it-account.test.ts`, the test named `I3.2` |
| I3.3 Edit and remove | TI3 | pass: `src/bun/claude-ext/it-account.test.ts`, the test named `I3.3` |
| I3.4 Connector add succeeds; when the command fails the answer carries the link | TI3 | pass: `src/bun/claude-ext/it-account.test.ts`, the test named `I3.4` |
| I3.5 Plugins: list, install, install that needs a command confirmed (409, then accepted by hash), update, enable, disable, uninstall, options on stdin, details; marketplaces add, remove, update | TI3 | pass: `src/bun/claude-ext/it-account.test.ts`, the test named `I3.5` |
| I3.6 Skills: list, the four states, create, import preview and import from a folder and from a local Git repository, reload | TI3 | pass: `src/bun/claude-ext/it-account.test.ts`, the test named `I3.6` |
| I3.7 Rules: add, remove, undo; folders add and remove; an unparsable file is refused and unchanged; a concurrent change gives `ext-settings-conflict` | TI3 | pass: `src/bun/claude-ext/it-account.test.ts`, the test named `I3.7` |
| I3.8 Hooks: add, update, remove; an entry that changed underneath is refused `ext-changed` | TI3 | pass: `src/bun/claude-ext/it-account.test.ts`, the test named `I3.8` |
| I3.9 Account: read; sign-in start, code and wait; with the requests unsupported → `terminal: true` | TI3 | pass: `src/bun/claude-ext/it-account.test.ts`, the test named `I3.9` |
| I3.10 Scopes `local` and `project` are refused for an account and for a multi-repository task; an untrusted folder is served from the neutral folder with the "trust this folder first" row | TI3 | pass: `src/bun/claude-ext/it-account.test.ts`, the test named `I3.10` |
| I3.11 A phone caller gets 403 `not-remote` and a step token 401 on every route; the CLI token is accepted on every route, approve included; the import preview's path is refused when the path probe denies it | TI3 | pass: `src/bun/claude-ext/it-account.test.ts`, the test named `I3.11` |
| I3.12 The child ran no hook, wrote no session file and sent no prompt (the stub's own record) | TI3 | pass: `src/bun/claude-ext/it-account.test.ts`, the test named `I3.12` |
| I3.13 An edit that changes only the address keeps the stored header value | TI3 | pass: `src/bun/claude-ext/it-account.test.ts`, the test named `I3.13` |
| I3.14 A rule that exists only in the worktree's local file is listed with that file and removed there; removing a rule that is nowhere answers `not-found` | TI3 | pass: `src/bun/claude-ext/it-account.test.ts`, the test named `I3.14` |
| I3.15 A slow install answers `pending` before its command has ended, and its job returns the result (fix round 1: the test asserts the 202 before anything is installed, not a time) | TI3 | pass: `src/bun/claude-ext/it-account.test.ts`, the test named `I3.15` |
| I3.16 Deleting and archiving a task close its child before the worktree is removed (the child's pid is gone first) | TI3 | pass: `src/bun/claude-ext/it-account.test.ts`, the test named `I3.16` |
| I3.17 With `CLAUDECODE` set in the core's environment, adding a server still works (F30) | TI3 | pass: `src/bun/claude-ext/it-account.test.ts`, the test named `I3.17` |
| I3.18 A `settings.json` that is a symbolic link is refused and both the link and its target are unchanged | TI3 | pass: `src/bun/claude-ext/it-account.test.ts`, the test named `I3.18` |
| I4.1 Two live sessions of one account: a sign-in in A makes B reconnect when B is idle | TI4 | pass: `src/bun/claude-ext/it-propagate.test.ts`, the test named `I4.1` |
| I4.2 On/off in A reaches B (same repository) and not C (another repository) | TI4 | pass: `src/bun/claude-ext/it-propagate.test.ts`, the test named `I4.2` |
| I4.3 A config change: idle B is guarded then reloaded now; busy C at its turn's end | TI4 | pass: `src/bun/claude-ext/it-propagate.test.ts`, the test named `I4.3` |
| I4.4 A held reload counts in `waitingChanges`; "Apply now" reloads; "From the next session" clears it | TI4 | pass: `src/bun/claude-ext/it-propagate.test.ts`, the test named `I4.4` |
| I4.5 Stack: a change asked on a backup is written on the first account and copied, skill switches and on/off lists included; a sign-in is not copied; in safe mode a rule edit stays on the first account and the answer says so; an on/off made on a backup is on the first account too | TI4 | pass: `src/bun/claude-ext/it-propagate.test.ts`, the test named `I4.5` |
| I4.6 After a core restart every live session is caught up once when idle | TI4 | pass: `src/bun/claude-ext/it-propagate.test.ts`, the test named `I4.6` |
| I4.7 An approval reaches a session of another account in the same repository | TI4 | pass: `src/bun/claude-ext/it-propagate.test.ts`, the test named `I4.7` |
| I4.8 A server that connected before now fails → `attention` and one app event; a never-connected one → `quiet`; fixed → withdrawn, one event | TI4 | pass: `src/bun/claude-ext/it-propagate.test.ts`, the test named `I4.8` |
| I4.9 Design B through the routes: a manager add of a server the backup has its own entry of (by hand, after the stack was made) leaves that entry, names it in `kept` (`mirrored: false`) and saves nothing of it; the stack's Save (preview, then `PATCH`) replaces it after saving it; Restore gives it back | TW (after review 8) | pass: `src/bun/claude-ext/it-propagate.test.ts`, the test named `I4.9`; red with `keepOwn` off in `realDeps` (409 `ext-stack-replaces`, or with `mirror` only: the stack's value on the backup) and with `keepOwn` on the Save path |
| I4.10 A server the backup switched on itself stays on when the first account switches it off through the route: no opposite switch and no empty list on the backup, the plain backup gets the switch, the answer names the own switch | TW (after review 8) | pass: `src/bun/claude-ext/it-propagate.test.ts`, the test named `I4.10`; red with `keepOwn` off, and with each of the own-switch branch's `deleteEntry`, R6-N1 `deleteAt` and `fates.set(…, "own")` dropped |
| I4.11 The running session of that backup is not switched off, while the plain backup's is | TW (after review 8) | pass after the R8-T1 fix (Test Loop, step 21); before it, failed on that product defect: `holdsSwitch` sent every switch-off to every account of the stack, and the backup's session stored `disabledMcpServers` beside its own `enabledMcpServers` |
| J1 Real crash, two accounts in one folder (R7-S1): A's edit is SIGKILLed mid-command; B's window lists A's copy before and after A is removed (`forget`), with Remove and no `own`; C on another folder lists nothing; B's Remove drops it and the next start puts nothing back | TW (after review 8) | pass: `src/bun/claude-ext/server-edit-orphans.test.ts`, "R7-S1: B's window lists A's copy…"; red with `ofShown`'s folder clause widened (C lists it) or dropped (B lists nothing), `dropEditsOf` ignoring `others`, and `servers.ts` `of`/`own` forced |
| J2 Same crash, no Remove (R6-S4): B's next start puts back the entry A's edit took away | TW (after review 8) | pass: `src/bun/claude-ext/server-edit-orphans.test.ts`, "R6-S4: without B's Remove…"; red with `dropEditsOf` ignoring `others` and with `recoverOne` not going through the sharing account |
| J3 Same crash, no account left in A's folder: removing A drops the copy once its command is seen gone (the positive control of J1 and J2) | TW (after review 8) | pass: `src/bun/claude-ext/server-edit-orphans.test.ts`, "R6-S4: removing A when no account is left…" |
| I5.1 Each area's `ls --json` equals the route's body | TI5 | pass: `src/cli/commands/claude-ext.it.test.ts`, the test named `I5.1` |
| I5.2 `mcp add-json <name> -` reads stdin; the secret is absent from the output | TI5 | pass: `src/cli/commands/claude-ext.it.test.ts`, the test named `I5.2` |
| I5.3 `install`, `approve`, `marketplace add`, `hooks add`, `skills import`: no terminal and no `--yes` → exit 1 and nothing changed; `--yes` → done | TI5 | pass: `src/cli/commands/claude-ext.it.test.ts`, the test named `I5.3` |
| I5.4 `mcp login --no-wait` prints the link; without it the command returns when the row is `connected` | TI5 | pass: `src/cli/commands/claude-ext.it.test.ts`, the test named `I5.4` |
| I5.5 A server name holding an escape sequence is printed escaped | TI5 | pass: `src/cli/commands/claude-ext.it.test.ts`, the test named `I5.5` |
| I5.6 `restart`, `reload`, `undo` | TI5 | pass: `src/cli/commands/claude-ext.it.test.ts`, the test named `I5.6` |
| I6.1 One secret string given as a header, an environment value, a URL query value and a plugin option is absent from: every route answer, the app events, `core.log`, the host log, the stub's argv record, an error forwarded from a failing `claude` command, and the CLI's output | TI6 | pass: `src/bun/claude-ext/it-secrets.test.ts`, the test named `I6.1` |
| LF1 Hold, "Server not found", and `setMcpServers` (F3–F6) | TL1 | pass on 2.1.350 and 2.1.348 (`scripts/claude-ext-facts.ts`) |
| LF2 `.mcp.json` in parent folders (F7) | TL1 | pass on both; when two folders define one name, the nearest folder's entry runs |
| LF3 The guarded reload and the changed definition (F8, F9) | TL1 | pass on both |
| LF4 Settings edits reach a running session; the worktree and the main checkout's local file (F19, F20) | TL1 | pass on both; permission rules took 1.1 to 3.0 s (§11.3) |
| LF5 `add-json -` on stdin; plugin `--json` shapes from a local marketplace (F21, F22) | TL1 | pass on both; shapes corrected in §11.3 |
| LF6 Strict launch starts nothing, and the launch hold beats a repository's own enable list (F27, F28); a `--mcp-config` server under strict | TL1 | pass on both; a `--mcp-config` server does start under a strict launch |
| LF7 `setMcpServers` keeps `${VAR}` literal; `add-json` refuses an existing name and refuses stdin inside a Claude session (F29–F31) | TL1 | pass on both; the marker is `CLAUDE_CODE_CHILD_SESSION` (§11.3). `--client-secret` not run on the real binary (it may write to the keychain) |
| LF8 **Not measured yet:** `setMcpServers` while a turn is open | TL1 | pass on both: connects in about 60 ms during an open turn and the turn stays open. The design still waits for the turn's end |
| LF9 **Not measured yet:** a dynamic server's name inside the hold list, then a reload: the dynamic copy stays connected | TL1 | pass on both: the dynamic copy survives the guarded reload, and a reconnect restarts the dynamic definition |
| LF10 **Not measured yet:** a changed project server switched off and on: which definition starts | TL1 | measured on both: off then on starts the **new** definition, so `mayEnable` is needed |
| LF11 **Not measured yet:** the `shownCommand` JSON of an install that runs a command (F23) | TL1 | measured on both; JSON in §11.3 |
| LF12 **Not measured yet:** `getHooksListing` with hooks disabled, and its event catalog | TL1 | measured on both: hooks are still listed, each `disabled: true`, and the catalog has all 35 events |
| LF13 **Not measured yet:** a `.mcp.json` probe in a parent of a task under Documents, Desktop or a cloud folder: denied, a prompt, or readable | TL1 | not measured: needs a person (it can raise a system permission prompt) |
| LF14 **Not measured yet:** an entry removed from `.mcp.json` while its server runs, then a guarded reload | TL1 | measured on both: the server stays connected through the reload; reconnect answers "Server not found" |
| LF15 The same script against the stub passes every measured case | TL1 | pass: every measured case as recorded, X1 to X5 included |
| E1.1 The manager button is in the header of a Claude task only, with the badge | TE1 | pass (Chromium and WebKit): `e2e/claude-ext-task.spec.ts`, the test named `E1.1` |
| E1.2 A pending project server shows the notice; Approve in the manager makes the row connected and the notice go | TE1 | pass (Chromium and WebKit): `e2e/claude-ext-task.spec.ts`, the test named `E1.2` |
| E1.3 A row that needs a sign-in: Sign in shows the link, Copy link and the account's email, then the row becomes connected | TE1 | pass (Chromium and WebKit): `e2e/claude-ext-task.spec.ts`, the test named `E1.3` |
| E1.4 A server that connected before fails → the task notice; fixed → gone | TE1 | pass (Chromium and WebKit): `e2e/claude-ext-task.spec.ts`, the test named `E1.4` |
| E1.5 "Restart session" shows its sentence; the next message continues the conversation | TE1 | pass (Chromium and WebKit): `e2e/claude-ext-task.spec.ts`, the test named `E1.5` |
| E1.6 The MCP link card has Open and Copy | TE1 | pass (Chromium and WebKit): `e2e/claude-ext-task.spec.ts`, the test named `E1.6` |
| E1.7 Switching tasks with the notice and the manager in use shows the other task's state | TE1 | pass (Chromium and WebKit): `e2e/claude-ext-task.spec.ts`, the test named `E1.7` |
| E2.1 Settings → Harnesses → Extensions opens the manager above Settings; Escape closes the manager only | TE2 | pass (Chromium and WebKit): `e2e/claude-ext-account.spec.ts`, the test named `E2.1` |
| E2.2 Add a server by form and by paste; edit; remove | TE2 | pass (Chromium and WebKit): `e2e/claude-ext-account.spec.ts`, the test named `E2.2` |
| E2.3 Install a plugin whose install runs a command: the command is shown before the second confirm; options with a secret field; uninstall; add a marketplace | TE2 | pass (Chromium and WebKit): `e2e/claude-ext-account.spec.ts`, the test named `E2.3` |
| E2.4 Skills: create, switch to "Only me", import after the file list | TE2 | pass (Chromium and WebKit): `e2e/claude-ext-account.spec.ts`, the test named `E2.4` |
| E2.5 Permissions: add a rule, Undo; a managed row has no remove | TE2 | pass (Chromium and WebKit): `e2e/claude-ext-account.spec.ts`, the test named `E2.5` |
| E2.6 Hooks: add, edit, delete | TE2 | pass (Chromium and WebKit): `e2e/claude-ext-account.spec.ts`, the test named `E2.6` |
| E2.7 Account: the status sections; sign-in unsupported → the terminal offer | TE2 | pass (Chromium and WebKit): `e2e/claude-ext-account.spec.ts`, the test named `E2.7` |
| E2.8 A stacked account shows the "changes are made on" line | TE2 | pass (Chromium and WebKit): `e2e/claude-ext-account.spec.ts`, the test named `E2.8` |
| E2.9 Design B in the window: the backup's own hand-edited rules stay when a rule is added from its window; no replace question; the notice is the core's "Saved on Claude Code. Backup account kept its own permissions: the copy left it as it was."; both files as expected | TW (after review 8) | pass (Chromium and WebKit): `e2e/claude-ext-account.spec.ts`, the test named `E2.9`; red with `keepOwn` off (the old question shows), the core's kept sentence dropped, and the window dropping the core's note |
| E3.1 Each of `/mcp`, `/plugin`, `/skills`, `/permissions`, `/hooks`, `/status`, `/login` opens its tab; then the run count is unchanged, the box is empty and the saved-drafts tray is unchanged | TE3 | pass (Chromium and WebKit): `e2e/claude-ext-slash.spec.ts`, the test named `E3.1` |
| E3.2 `/mcp reconnect x` shows a confirmation and does nothing until confirmed | TE3 | pass (Chromium and WebKit): `e2e/claude-ext-slash.spec.ts`, the test named `E3.2` |
| E3.3 The same on a task that never ran | TE3 | pass (Chromium and WebKit): `e2e/claude-ext-slash.spec.ts`, the test named `E3.3` |
| E3.4 On a non-Claude task `/mcp` is sent as text | TE3 | pass (Chromium and WebKit): `e2e/claude-ext-slash.spec.ts`, the test named `E3.4` |
| E3.5 The slash list shows the manager rows for a Claude task only | TE3 | pass (Chromium and WebKit): `e2e/claude-ext-slash.spec.ts`, the test named `E3.5` |
| E3.6 `/reload-plugins` opens the reload confirmation and sends nothing; confirming runs the guarded reload | TE3 | pass (Chromium and WebKit): `e2e/claude-ext-slash.spec.ts`, the test named `E3.6` |
| E4.1 The manager with 60 servers, worst-case names, a long hook command and a narrow window has no overflow, in light and dark, Chromium and WebKit | TE4 | pass (Chromium and WebKit): `e2e/claude-ext-layout.spec.ts`, the test named `E4.1` |
| E4.2 `run-panel-header.spec.ts` and `task-card-bounds.spec.ts` pass | TE4 | pass (Chromium and WebKit) |
| L1 (owner) In a task, sign in to a real HTTP MCP server that uses OAuth: the browser opens, the row becomes connected, no restart | owner | not done |
| L2 (owner) Plugin X and connector X: plugin X's server is connected in a new task and connector X is listed as hidden. If it is listed as "choose the connector", record that F26 is false | owner | not done |
| L3 (owner) Sign in to, and add, a claude.ai connector: record which step made it connected (I finished, Reload, Restart session) and whether `claude mcp add --web` worked with no terminal | owner | not done |
| L4 (owner) Account sign-in on a signed-out account from the Account tab; record whether a session already running used it without a restart | owner | not done |
| L5 (owner) Install one marketplace plugin from the manager and use one of its commands in a task | owner | not done |
| L6 (owner) Approve a `.mcp.json` server in the terminal, then open the task in Agetor: it is listed as approved. If not, record where 2.1.348 stored the approval | owner | not done |
| L7 (owner or CI) `bun run test:win` on Windows: the host files pass | owner | not done |

## 6. Execution waves

One pull request (owner (grill) D23). Each wave ends in a barrier: `bun run typecheck`, `bun run lint:async`, `bun test` on the folders the wave touched plus `src/bun/host/` and `src/bun/route-policy.test.ts`, then one checkpoint commit. The checkpoint commits are the review units and the pull-request text lists them. Within a wave no two tasks own the same file (checked in §10). A task codes against the interfaces pinned in §3.3, §3.4 and §3.18 when its dependency is in the same wave.

| Wave | Tasks (parallel) | What exists at the barrier |
| --- | --- | --- |
| 1 | T1, T4, T5, T7, TL1 | the shared contract and core interfaces, a stub that behaves like Claude, the tables, the mirror's new keys, and the fact script run against the installed `claude` and against the stub. Nothing calls them yet; the existing suite is green, the stub's old tests included |
| 2 | T2, T6, T8, T15 | the host answers `request`; the launch input takes a hold; the settings editor; the `claude` runner, the readers and the read-only trust check; discovery fixed |
| 3 | T3, T9, T11, T13a, T13b, T13c, T13d, T13e | host ops and the `ext-session` child; every domain service, unit-tested with fakes |
| 4 | T10, T18, T19a | sessions resolve to a host or a child; the driver passes the hold and reports idle; the webview API and store compile against the route table of §3.13 (nothing calls them yet) |
| 5 | T14, T16, T17, T20, T21, T22, T23, T24 | every launch carries the hold; routes are served; the CLI lands with its routes, so the test that matches every CLI call to a route stays green; the six tabs exist as components |
| 6 | T19b, T25, T26, TI1–TI6 | the window and its entry points; registries; integration tests green |
| 7 | TE1–TE4, T27 | e2e green; docs match the diff |
| 8 | T28 | the full gate after the last edit; the ledger filled; the owner's checklist handed over |

**Fact gate at the wave 1 barrier.** TL1's results are compared with §2.2. The launch design rests on F3 to F9 and F27 to F29; if one of them differs on the installed `claude`, wave 3 does not start until §3 is corrected and the owner has seen the change.

**Known red inside a wave, green at its barrier:** `protocol.test.ts` (the pinned command list, T2), `route-policy.test.ts` (pinned lists, T16), `dictation-fields.test.ts` (T19a), `e2e/run-panel-header.spec.ts` (T25 owns the update). No barrier is knowingly red.

**Wave 5 is the first wave that changes what a user's task does** (the launch hold). It is reviewed before wave 6 builds on it, together with waves 2 and 3 (tags `trust`, `concurrency`, `state`).

**Owner checkpoints.** After wave 6: screenshots of the six tabs, the notice and the header button, light and dark. After wave 7: the live checklist L1–L7. In an unattended run each is recorded as **skipped**, never as passed, and L1–L6 stay "not done" in the ledger until the owner does them.

## 7. Invariants, runtime shape & risks

### 7.0 Invariants

| # | Rule | Enforced at | How it is held |
| --- | --- | --- | --- |
| 1 | What a Claude launch may start is decided in one place | `claude-ext/launch-hold.ts`, reached from `spawnClaudeOnHost` and from `session.ts` for a child | T14's test fails when `spawnClaudeSdk` is reached with no hold; a failure inside the hold gives a strict launch, never an open one |
| 2 | An approval is a repository, a name and a fingerprint | `approvals.classify`; `approve` and `reject` compare the fingerprint the caller saw | TI2 I2.3, I2.12 |
| 3 | Only `host/claude-ext-ops.ts` calls the SDK's MCP, plugin, skill, rule, hook, status and sign-in methods | that module | a static test in T3 greps `src/bun/host` for those method names outside it (`applyFlagSettings` excepted: the effort setting uses it) |
| 4 | For this feature, only `settings-edit.ts` writes a Claude settings file and only `claude-cli.ts` runs a `claude` subcommand. `hook-installer.ts` keeps writing its own hook entries into the local file, under the same path lock | those modules | a static test in T16 greps `src/bun/claude-ext` for `atomicWriteFile`, `writeTaskDirFileAtomic` and `coreSpawn` outside the allowed files |
| 5 | A secret is never in a process argument, a log, a route answer, an app event or CLI output | `redactMcpConfig` (one implementation), applied in `claude-ext-ops.ts` and `routes.ts`; definitions travel on stdin | TI6 |
| 6 | A `request` is never logged, acked or remembered | the one `request` branch of `socket-server.ts` | T2, TI1 I1.10 |
| 7 | Agetor's own changes to an account's configuration, and mirror writes into it, never overlap | `withAccountWrite`, on the mirror's per-destination lock. A mirror that reads the first account during a `claude` command is not excluded; the mirror after the change repairs it | T9 |
| 8 | The webview keeps one copy of the manager's state | `lib/claude-ext-store.ts`; `RunPanel`, the notice, the pickers and the window read it and call its actions | TE1 E1.7 |
| 9 | Agetor adds no text to a message and puts nothing new in a prompt | `interceptManagerSlash` sends nothing; no launch text changes | TE3 |
| 10 | No clock ends work an agent is doing | the sign-in hold is a comparison in `isIdle()`; the child's idle close ends a session that never had a prompt | `no-time-limits.test.ts` unchanged |
| 11 | A phone and a pipeline step never reach these routes | `ROUTE_POLICY` (`remote` absent, `callers: "app+cli"`) | TI3 I3.11 |
| 12 | The `ext-session` child never sends a prompt, never runs a hook and never saves a session | `host/claude-ext-session.ts` | TI3 I3.12 |
| 13 | Trust is decided only in `claude-trust.ts` | `isClaudeTrusted`, the one read-only check `session.ts` and `claude-cli.ts` use | `claude-trust-launch-paths.test.ts` (T8) |
| 14 | A changed or unapproved definition never starts through Agetor | `guardSession` before every reload, `guardedReconnect` for every reconnect, `mayEnable` for every switch-on, the launch hold for every launch and child | TI2 I2.13, I2.15, I2.19 |
| 15 | The host owns the set of servers connected live; the core asks for one change at a time | `state.dynamic` and the per-session chain in `claude-ext-ops.ts` | T3, TI1 I1.13 |

### 7.1 Lifecycle matrix: a project (`.mcp.json`) server

Columns are the state of one entry (one file, one name). Each cell is what the session and the record must be left with. Fix round 1: an answer is a row per definition (file, name, fingerprint), so "row replaced" below reads "a row written for this definition": an answer about another definition stays, and in another session a live copy is removed only when the definition it runs was rejected or its name left the files. "Held" means in `disabledMcpjsonServers` for that launch. "Live" means connected with `dynamic-add`; "loaded" means Claude started it itself as a project server.

| Mechanism | pending-new | pending-changed | approved | rejected | chain unreadable |
| --- | --- | --- | --- | --- | --- |
| First start of a task | held; notice | held; notice "changed" | loaded | held; no notice | strict launch; notice with "Restart session" |
| Follow-up after an idle release, resumed session | same as a first start (the hold is recomputed) | same | same | same | same |
| Stack swap continuation on another account | same (the record belongs to the file, not to an account) | same | same | same | same |
| Boot: live host, log replayed | nothing relaunches; the host reports its own launch hold and live set through `capabilities`; `reconcileSession` runs at the first idle | same | same | a live copy is removed at that reconcile | `overview.strict` from the host's report |
| Boot: relaunch of a message the host never took | same as a first start | same | same | same | same |
| "Restart session" | same as a first start | same | same | same | same |
| A `manager` or `census` child, in any folder | held (the child has the same hold for its own folder); never approved from there by itself | held | loaded | held | the child starts strict |
| Approve, no turn open | row written; `dynamic-add` connects it if it can be connected live, else "Restart session to load it" | same, replacing the row | — | row replaced; connects the same way | refused: nothing to approve until the file reads |
| Approve while a turn runs | row written; connected at the turn's end, also across a core restart | same | — | same | refused |
| Approve reaching another session of the repository | no conversation yet: connected at its next idle. Otherwise it waits for "Apply now" | same | — | same | — |
| Reject | row written; stays held | row replaced; an old copy that is live is removed; one that is loaded stays up and "Restart session" is offered | row replaced; a live copy is removed at once; a loaded one stays up (F8) and "Restart session" is offered | — | refused |
| The entry changes while its server runs | — | — | becomes pending-changed; the approved copy keeps running, live or loaded (F9); notice; reconnect, a sign-in's reconnect and off-then-on are refused `ext-changed` | stays rejected only while the fingerprint matches, else pending-changed | — |
| Guarded reload (any change, `/reload-plugins`) | `hold` sent first; stays held (F8) | same | untouched if it runs; a loaded-eligible one added since launch connects | stays held | the reload is refused `ext-not-trusted` with the reason |
| The entry is removed from the file | row kept (harmless); nothing listed | same | a live copy is removed at the next reconcile; a loaded one is listed as "removed from the file" (what a reload does to it is not measured, LF14) | row kept | — |
| The same name in a second file of the chain | held unless every entry is approved; never connected live; loads from the next launch once all are approved | same | same | held | — |
| The entry uses `${…}` | as pending-new | as pending-changed | never connected live (F29); loads from the next launch; "Restart session to load it" | held | — |
| Task deleted or archived | approval rows are kept (they belong to the file) | same | same | same | — |
| Account removed | approval rows kept; that account's seen-rows and census removed (`forgetHarness`) | same | same | same | — |
| Claude older than 2.1.348 | strict launch | strict launch | normal launch | strict launch | strict launch |
| A host from an older build, still running | it started every server and cannot say so; the overview has `supported: false` and "Restart session" | same | same | same | same |
| Kill switch `AGETOR_CLAUDE_EXT_HOLD=0` | starts (as today); the overview says the hold is off | same | starts | starts | starts |

### 7.2 Axis table: which account a change is written to

The new input is the account's place in a stack. "First" = the stack's first member. Sessions are the live Claude sessions that must catch up.

| What is stored | Where Claude keeps it | Unstacked account | Asked on the first account | Asked on a backup | Copied by the mirror | Sessions that catch up |
| --- | --- | --- | --- | --- | --- | --- |
| Server, "All my projects" | account `.claude.json` | that account | first | first | yes (today) | the account's and its stack's, by guarded reload |
| Server, "Only me, this repository" | account `.claude.json`, under the source repository | that account | first | first | yes (today) | same |
| Server, "Shared with the project" | the worktree's `.mcp.json` | the worktree | the worktree | the worktree | not an account file | sessions in that repository; it arrives as pending-new and must be approved |
| Plugin installed, enabled, options; marketplace | account plugin folders, `settings.json` | that account | first | first | yes (today) | by guarded reload |
| Skill created or imported for the user | account `skills` folder | that account | first | first | yes (today) | by `reload-skills` |
| Skill switch | `skillOverrides` in `settings.json` | that account | first | first | **new (T7)** | none needed (F19) |
| Permission rule, extra folder, hook, "All my projects" | account `settings.json` | that account | first | first | full mode: yes (today). Safe mode: no, as that mode promises; the change stays on the first account and the manager says so | none needed (F19) |
| The same, "Only me, this repository" | where Claude keeps it (`settingsFoldersOf`): the main checkout's `.claude/settings.local.json`, or the session folder's | that folder | that folder | that folder | not an account file | none needed (F19, F20) |
| The same, "Shared with the project" | the worktree's `.claude/settings.json` | the worktree | the worktree | the worktree | not an account file | none needed |
| Server on/off (task scope only) | account `.claude.json`, under the source repository | that account | first | that backup (Claude writes it there) **and** the first account (§3.11) | **new (T7)** | that repository's sessions on every account of the stack, by `toggle`: off everywhere, on where the account has it stored on (fix round 1) |
| A backup's own server, rule, folder or hook (fix round 1) | that backup's `.claude.json` or `settings.json` | — | — | that backup (`own`) | no; a change on the first account that would replace it names it first (§3.11) | that account's |
| MCP sign-in | the account's own credential store | that account | that account | **that backup** (never redirected) | never | same account, by `reconnect` |
| Account sign-in | the account's own credential store | that account | that account | that backup | never | "Restart session" offered |
| Project-server approval | Agetor's table, per file and name | — | — | — | not an account file | every account's sessions whose folder path includes that file, by `reconcileSession` |
| Seen servers, census | Agetor's table and preference, per account | that account | first | that backup | never | — |

### 7.3 Lifecycle matrices: the `ext-session` child and an open sign-in

**The child** (a helper that never has a prompt):

| Mechanism | starting | idle | in a call | sign-in open |
| --- | --- | --- | --- | --- |
| A request for the same account and folder | waits for it | reuses it | queued behind the call | reuses it |
| Two minutes with no request | — | closed (stdin EOF); the next request starts a new one | not counted | kept, up to ten minutes |
| The manager closes | no effect | no effect (the clock closes it) | the call finishes | kept |
| Core quits (either quit choice) or `POST /daemon/shutdown` | its stdin closes with the core, so it exits; no quit step waits for it | same | same; the caller is gone | same; the sign-in is abandoned and can be started again |
| The task is deleted or archived, or its worktree is removed | a task-folder child is closed first (`claudeExtCloseForTask`), before the hosts are ended and the folder is removed | same | closed after the call, bounded by the call's own timeout | closed; the sign-in is abandoned |
| Core crashes | its stdin closes, so it exits; its `claude` exits on its own stdin closing | same | same | same |
| The child is killed | the request fails `ext-no-session`; the next one starts a new child | the next request starts a new one | the call fails `ext-no-session`; a read is retried once | the sign-in is abandoned |
| The account is removed or switched off | closed | closed | closed after the call | closed |
| A task for the same account starts | no effect (they are separate processes) | no effect | no effect | no effect |
| The computer sleeps | resumes; a timed-out call fails `ext-no-session` | the idle clock runs from wake | same as starting | kept if within ten minutes of wall time |

**An open sign-in:**

| Event | MCP sign-in on a live task session | MCP sign-in on a child | Account sign-in (always on a child) |
| --- | --- | --- | --- |
| The user finishes in the browser | Claude's own callback connects it; the next status read shows `connected`; `afterChange auth` | same | `login-wait` answers; `afterChange`; sessions started before get `restart: "signed-in"` |
| The user closes the manager | the session stays held from release for the rest of the ten minutes; finishing later still connects | the child is kept for the ten minutes | same |
| Ten minutes pass | the hold ends; nothing is stopped; a later finish fails in the browser and the user starts again | the child closes | the child closes |
| The task's turn starts | no effect (F10) | — | — |
| Stop, delete or archive of the task | the host ends; the sign-in is abandoned | — | — |
| The core restarts | the host is alive; the hold is gone (it was in memory), so an idle release may end the session; the sign-in is then abandoned | the child is gone | the child is gone |
| A second "Sign in" for the same server | a new address replaces the old one | same | same |
| The server is switched off meanwhile | `ext-server-off` on the next step | same | — |
| The `claude` has no sign-in request | `ext-signin-unsupported`; the manager offers a terminal on that account | same | same |

### 7.4 Drive table: a live Claude session

Agetor does not choose the state a session is in when the first request arrives. Rows are those states; cells say what happens, from the fact named, or "not measured".

| Session state | read (`status`, `rules`, `hooks`, `skills`, `info`) | `toggle`, `reconnect` | `auth-start` | `dynamic-add`, `dynamic-remove` | guarded `reload-plugins` | `reload-skills` |
| --- | --- | --- | --- | --- | --- | --- |
| Idle between turns | answers (F25) | answers | answers in about 0.5 s (F14) | connects at once (F6), or answers `connected: false` after up to 30 s when the server does not come up (F29) | applies, or `held` with the cost (F10) | answers |
| A turn is running | answers (F10) | answers (F10) | not measured; allowed, an error is shown as Claude's message | **not measured (LF8)**: Agetor waits for the turn's end | refused `busy` (F10); done at the turn's end | waits for the turn's end |
| Waiting on a permission or question card | treated as "a turn is running" | same | same | same | same | same |
| Compacting | treated as "a turn is running" | same | same | same | same | same |
| The core has just reattached and is replaying the log | answers (a request is not a logged command) | answers | answers | waits for `sessionIdle` after the replay | waits for `sessionIdle` | waits |
| The session is finished or stopping | `no-session` → the route falls back to a child for reads | `ext-no-session` | `ext-no-session` | the approval row is written; it applies at the next launch | nothing to do | nothing to do |
| The host is from an older build | `ext-unsupported` with "Restart session" | same | same | same | same | same |
| `claude` does not know the request | `ext-cli-too-old` for that tab only (F15) | same | `ext-signin-unsupported` | `ext-cli-too-old`; the approval applies at the next launch | `ext-cli-too-old` | `ext-cli-too-old` |
| Servers still connecting after launch | rows are `pending`; no notice before 5 s | answers | answers | connects | applies | answers |
| A held reload is waiting | answers | answers | answers | connects | "Apply now" reloads without the hold | answers |
| Strict launch | lists only the pipeline's server, with the reason banner | — | — | refused: approve applies after "Restart session" | refused with the reason | answers |
| A held server is present anyway (hold violation) | listed with a danger notice | answers | answers | — | applies | answers |
| State cannot be told (the request timed out) | the tab shows "No answer from this session" with Retry; nothing is assumed | `ext-not-confirmed`: the change may or may not have applied; the next read shows the truth | same | same; the next reconcile compares with the host's own set | same | same |

**Where a reader must say "not here":** a server held at launch is absent from `status` (F4), so `servers.list` adds it from the launch hold, never from the status; a hidden connector is absent too and is added from the census; a server connected live reports scope `dynamic` (F6), so its real source comes from the chain and the host's `capabilities.dynamic`; a folder's source in `rules` is unreliable (F16), so it is read from the files.

### 7.5 Notice table

| Server's last known status | Connected before on this account | Result |
| --- | --- | --- |
| `connected` | any | nothing; the seen-row is written |
| `needs-auth` | yes | attention: "needs a sign-in" |
| `needs-auth` | no | quiet count |
| `needs-auth` | lookup failed | quiet count (never a false alarm) |
| `failed` | yes | attention: "stopped working" |
| `failed` | no, or lookup failed | quiet count |
| `pending`, within 5 s of launch | any | nothing |
| `pending`, later | any | quiet count |
| `disabled` (switched off by the user) | any | nothing |
| held, pending-new or pending-changed | — | the project-server notice |
| held, rejected | — | nothing |
| a connector hidden for a plugin | — | nothing; listed in the manager with the reason |
| a plugin server dropped with no connector identified | — | quiet count; the manager asks which connector to hide |
| a duplicate found on a live session | — | "Restart session" offered (`duplicate-found`); no warning |
| an approved server that cannot be connected live | — | "Restart session to load it" (`load-approved`) |
| an MCP request parked with no open run | — | listed under `asks` with its actions |
| a reload held for its cost | — | `waitingChanges`; "Apply now" / "From the next session" |
| strict launch, or a hold violation | — | danger notice with the reason |
| the host cannot answer `request` | — | the button says "Restart session to manage" |
| nothing read yet and no live session | — | nothing; the overview starts no process |

### 7.6 Runtime shape

- **One core per data folder**, so `withAccountWrite` and the propagation marks are in memory. The app and the CLI reach the same core. A second data folder on the same machine (the dev build beside the release build) has its own approval table and edits the same Claude files; the editor's re-read (§3.10 step 5) narrows that race and does not remove it. Claude's own terminal can edit a settings file at the same moment; the same re-read applies. Agetor never writes `.claude.json` for this feature: only `claude` itself does, and the existing mirror. `hook-installer.ts` rewrites the local settings file at every launch; it and the editor share one path lock.
- **Hosts outlive the core.** A host from an older build answers `ext-unsupported`; nothing else about it changes. A host from this build with an older core: the old core never sends `request`.
- **Crash between steps.** After `claude mcp …` succeeds and before the other sessions are told: on restart every live session is caught up once. Between a backup and the write: an extra backup, the file intact. Between the remove and the add of an edit: the server would be gone (`add-json` cannot replace an entry, F31); since fix round 1 the old entry is in `<dataDir>/claude-ext-server-edits/` and the next start puts it back (a launch waits at most 10 s for that, then starts with no MCP server). Between an approval row and the connect: the row stands, and the next `sessionIdle` connects it, because `reconcileSession` compares the rows with what the host runs.
- **Dependency outage.** `claude` missing or not answering: each tab shows the error; the launch hold falls to strict only when it has something to hold and cannot. The hold adds one file probe per parent folder to every launch; they run together and are bounded by the task-directory helper's own 10 s budget, with no retry after a timeout. Network down: a marketplace or Git command fails with Claude's or git's message.
- **Kill switch.** `AGETOR_CLAUDE_EXT_HOLD=0` (also `false`, `off`, `no`) turns §3.6 off: no hold, no deny-list, never strict. It is read in `launch-hold.ts` only (`holdSwitchedOff()`, which `guardSession` also asks), logged the first time it is seen and shown in the manager. Nothing else has a switch; an unsupported call already degrades per tab.

### 7.7 Blast radius and rollback

- Every Claude launch passes through the hold: a bug there is a task that starts with no MCP servers, or with one it should not have. Waves 3 and 5 are reviewed for it.
- The host protocol gains a tenth command type; the pinned list changes; `HOST_PROTOCOL` does not.
- The Claude stub is used by every Claude test; T4 keeps its existing answers.
- `RunPanel`'s send path gains one early return; `route-policy.test.ts`'s pinned lists and the mirror's key list change.
- Migration 105 adds two tables and changes none. Reverting the build leaves them unused. An approval made meanwhile is lost with the revert, and the servers start unasked again, as today.
- No feature flag: the manager is additive, and the two launch changes have the kill switch.

### 7.8 Cross-repository and upstream dependencies

| Dependency | State | Order |
| --- | --- | --- |
| PR #342 (`fix/agetor-claude-code-builtin-skills-tools`, head `10a894b8`) | open when this plan was written | cut the branch from it, or from `main` after it merges (owner (grill) D22); re-check §2.1's anchors against the head used |
| Upstream issue on the duplicate connector (linked from the investigation) | open | none: §3.8 does nothing once Claude stops dropping the plugin server |

## 8. Open questions and assumptions

**Unratified (touch a trust boundary; the plan takes the narrowest safe option; they belong in the pull-request text):**

| # | Decision made by the planner | Why this option | If the owner disagrees |
| --- | --- | --- | --- |
| U1 | Which of Claude's own approvals count (§3.7): the account's `.claude.json` and `settings.json`, and the main checkout's `settings.local.json` only when git does not track it. Never the repository's own `.claude/settings.json`. A rejection recorded anywhere wins | Owner (grill) D7 says terminal approvals count; a file a clone ships could approve itself. Where 2.1.348 writes a terminal approval is not measured (L6) | Widen or narrow the list in `readClaudeOwnApprovals` |
| U2 | Strict launch (no MCP servers at all, F27) when a `.mcp.json` on the path cannot be read, or Claude is older than 2.1.348 and something would be held (K7). **Possible cost:** a task under a folder macOS protects (Documents, Desktop, a cloud folder) may have a parent whose probe is denied, and would then start with no MCP servers until the folder is readable. That case is not measured (LF13) | Starting everything breaks D6; refusing to start breaks "nothing blocks" | Start as today with a warning; or treat a denied parent **above** the repository as "no file there" |
| U3 | The kill switch `AGETOR_CLAUDE_EXT_HOLD=0` exists | A wrong hold would otherwise need a new build to undo | Drop it |
| U4 | `/reload-plugins` is intercepted too (K16): it opens the manager's reload confirmation | A plain reload starts a project server added since launch without asking (F8) | Leave it to Claude and accept that gap |

**Assumptions (planner's choices the owner has not seen):**

- An approval made in Agetor is not written into Claude's files, so the terminal asks on its own (K9).
- An approval belongs to one file and one name. A name that two folders on the path both define is held until both are approved, and then loads from the next launch, never live.
- A pending server is shown exactly as written in the repository's file, values included, so the user approves what they can see.
- Approving connects the server to the session in front of the user (with a line about the cost when it has a conversation). Other sessions of the repository with a conversation are asked first ("Apply now" / "From the next session"); ones with none connect by themselves.
- An approved server whose entry uses `${VAR}` loads after "Restart session", not live (F29).
- "Only me, this repository" writes the `.claude/settings.local.json` Claude reads for it (the main checkout's where Claude keeps it there, fix round 1), and Agetor adds that file to the repository's `info/exclude` when git does not already ignore it.
- A `settings.json` that is a symbolic link (a dotfiles setup), or whose `.claude` folder is one, is refused with a clear message rather than replaced or written through.
- On a stack in safe mode a rule, folder or hook change stays on the first account, because that mode promises not to copy them; the manager says so.
- Server on/off is offered in a task only, not at account level; on a backup account it is also applied to the first account, and it reaches the sessions of every account of the stack (fix round 1).
- The duplicate check before a first launch covers plugins enabled for the whole account. A plugin enabled for one repository is found from the first running session, and then needs one "Restart session".
- No field in the manager has a microphone.
- Backups of edited settings files are kept under the data folder, 0600, the newest 20 per file. A settings file can hold `env` values, so a backup can too.
- Skill import from a Git address runs `git clone --depth 1` with the user's own git configuration and credential helper; an address that carries a user name or a password is refused, except the user `git` (`git@host:…`, fix round 1).
- A session still running on a host from before this change keeps every server it started; it is told apart only by "Restart session to manage".
- Notices are current state only; nothing is written to a task's history (K18).
- Requests that can run long answer "pending" and finish in the background, so the manager never holds one of the webview's few connections.

**Not measured (each has a fallback in the design and a ledger row):**

| What | Fallback in the design | Settled by |
| --- | --- | --- |
| Whether a connector's address equals the plugin server's (F26) | the "choose the connector to hide" picker | L2 |
| Where 2.1.348 stores a terminal approval of a project server | the server is asked about once in Agetor | L6 |
| `setMcpServers` while a turn is open | Agetor never calls it during a turn | LF8 |
| A dynamic server's name in the hold list, then a reload | `reconcileSession` runs after every reload and adds it again | LF9 |
| A changed project server switched off and on | switching on is refused until the new entry is approved | LF10 |
| The `shownCommand` JSON of an install that runs a command (F23) | an unknown shape is shown as Claude's own message, and nothing is installed | LF11 |
| The hooks listing and its event list with hooks disabled | the Hooks tab reads the files and uses a static event list | LF12 |
| Probing a parent folder macOS protects | strict launch (U2) | LF13 |
| An entry removed from `.mcp.json` while its server runs | listed as "removed from the file" | LF14 |
| A `--mcp-config` server under a strict launch (the pipeline's own) | by the flag's own help text; a failure would show as a pipeline step with no step tools, caught by I2.6 | LF6 |
| The step after a connector sign-in on claude.ai; `claude mcp add --web` with no terminal | "I finished", then Reload, then "Restart session"; the claude.ai link | L3 |
| Whether a running session uses a new account sign-in | "Restart session" is offered | L4 |
| Windows and Linux | every measurement ran on macOS; the host tests run on Windows | L7 |
| Which entry Claude uses when two folders define one name | the name is held unless every entry is approved | — |

**Carried from the grill:** the undocumented SDK calls may disappear (each tab detects its own call, owner (grill) D24); PR #342's head may move before execution starts (re-check §2.1's anchors; four were off by one line at `10a894b8` and are corrected here).

## 9. Completeness ledger

| Item | Disposition | Task, reason or who decided |
| --- | --- | --- |
| The duplicate rule, the first-launch check, the hidden-connector row | In | T11, T13a, T14 |
| Unapproved project servers held; approve, reject, changed definition | In | T11, T13a, T14, T20 |
| The hold on every launch path (start, resume, swap, restart, boot relaunch) | In | T14; TI2 I2.11 |
| A server added to `.mcp.json` after launch must not start on a reload | In | T9 (`guardSession`), T25 (`/reload-plugins`) |
| Discovery looks under the worktree path for this-repository servers | In | T15 |
| Plugins installed for this repository only, missing from discovery | In | T15 |
| The link in an MCP link request cannot be clicked | In | T1, T25 |
| An MCP request with no open run shows no card | In | T10 (accessors), T9 (overview), T25 (notice) |
| A session released during a sign-in | In | T10 (`setSdkExtBusy`), T13a |
| Mirroring on/off and skill switches across a stack | In | T7 |
| The mirror's lock shared with config-changing commands | In | T7 (export), T9 |
| Other running sessions catch up | In | T9, T10 (`sessionIdle`), T14 |
| A reload that costs a cached conversation asks first, in every session | In | T9, T21 |
| "Restart session" | In | T14, T16, T25 |
| Secrets out of process arguments and logs | In | T8, TI6 |
| The settings editor: typed edits, backup, undo | In | T6, T13c, T13d |
| A `runCapture` variant that keeps stderr and the exit code | In | T8 (`runClaudeCli` uses `coreSpawn` directly) |
| `AvailableCommand` / `AvailableExtension` in one place | In | T1, T15, T18 |
| `useAgentCapabilities` and `SkillsPicker` never refresh | In | T25 |
| The "Command output" bubble and command chip of an old `/mcp` message | In | T25 |
| The `ExtensionPicker` footer and empty state; `HarnessAccountRow` | In | T25 |
| A Tabs primitive | In | T19a |
| The Claude stub's MCP, plugin, skill, hook, rule, status and sign-in answers, and its subcommands | In | T4 |
| The stub held to the real `claude` | In | TL1 (LF11) |
| New real-host tests in `EXCLUSIVE_FILES` with weights | In | T3, T26 |
| Pinned lists: `HOST_COMMAND_TYPES`, route-policy lists, dictation exclusions, header buttons | In | T2, T16, T19a, T25 |
| `claudeExt:` preferences hidden from the preference routes | In | T16 |
| Rows of a removed account | In | T5 (`forgetHarness`), T16 |
| CLI usage text and escaping | In | T17 |
| Docs: new `claude-extensions.md`, the Topic map, `harness-claude-code.md:65`, `agent-host.md`, `security.md`, `harness-stacks.md`, `task-lifecycle.md`, `prompt-composer.md`, `run-panel.md`, `testing-seams.md`, `persistence.md`, `CLAUDE.md` (rules and the environment list), README lines 33 and 54 | In | T27 |
| An older host or an older `claude` | In | T2, T3, T10; §7.4 |
| A read-only trust check exported from the trust gate | In | T8 |
| A manager child closed before delete and archive remove the worktree | In | T10, T14 |
| One shared helper for the neutral folder (two private copies today) | In | T8 |
| `spawnThroughCore` exported for the child | In | T3 |
| The tests that pin the migration list | In | T5 |
| The hook installer and the editor writing one local settings file | In | T6 (one path lock) |
| Long requests holding a webview connection | In | T16 (jobs), T18 |
| A folder-copy helper for project skills | In | T13c |
| The facts re-measured on the installed `claude` before anything is built on them | In | TL1, wave 1 |
| Duplicate connectors for a plugin enabled in one repository only | In | T11 (`noteLiveStatus`), T9 |
| Windows: the host files and the child | In (tests); behaviour unmeasured | T3 keeps `host/` tests platform-neutral; L7 |
| Existing data to migrate | None | the two tables start empty; a terminal approval is adopted on first sight (§3.7 row 4) |
| Code orphaned by the change | None found | the duplicated row types are removed by T15 and T18 |
| A Settings section for the manager (`SETTINGS_SECTIONS`) | Out | the entry is the account row's button (owner (grill) D1); a section would be a second way in |
| Recently blocked calls in Permissions | Out | owner (grill) D13 |
| Other agents; the phone | Out | owner (grill) D33 |
| Automatic updates of added skills | Out | owner (grill) D12 |
| `/config`, `/agents`, `/memory` and other terminal panels | Out | not asked for; different tickets |
| Writing Agetor's approvals into Claude's files | Out | K9; Claude has no command for it |
| A managed-settings (enterprise policy) editor | Out | managed rows are shown read-only; editing them is an administrator's job |
| Interception of slash commands on the phone and in `agetor send` | Out | owner (grill) D33; the CLI has `agetor claude …` instead. A `/reload-plugins` sent from there is not guarded |
| On/off at account level, with no task | Out | Claude stores it per repository (F13); there is no repository there |
| A microphone in the manager's fields | Out | configuration values, not prose; §3.15 |
| Restarting sessions that run on a host from before this change | Out | nothing may end a working agent; the user gets "Restart session" |

## 10. Self-check

Done as a separate pass after the plan was saved: two fresh read-only agents read the file from disk (one walked every fact, criterion and assumption through §3 and §7; one checked the partition, the repository's rules, 62 anchors and every named helper against the tree at `10a894b8`), and four doubts were then measured on `claude` 2.1.348 with a temporary profile. "Changed" names what was edited in this file.

| Fact, assumption, criterion or acceptance item | Walked through | Found → changed |
| --- | --- | --- |
| F1, C4 | §3.6 step 5, §3.8, from a first launch, a boot relaunch and a live session | The census could not get a child: the manager's child for the same account and folder carries the deny-list, so a census through it would see the plugin connected, store "nothing to hide", and flip on the next launch; started from the launch hold it would wait on itself. → `ExtSessions.census`, a separate child with no deny-list; `census: "run" / "stored" / "none"` in §3.6; live sessions feed the census and never remove from it (§3.8) |
| F2 | §3.6 step 6 | Not cited anywhere → cited in step 6 |
| F3, F7 | §3.5 children, §3.8 | A child in the neutral folder had no hold, so a `.mcp.json` in a parent of the data folder would start unasked on every Settings open and every census. → every child gets steps 0–4 for its own folder (§3.5); case I2.15 |
| F4 | §3.6, §2.4's threat | Not measured against a repository that enables its own servers. → measured: the hold wins (F28); case I2.21 |
| F5 | T13a `actions` | A held row could be offered on/off and reconnect, which answer "Server not found". → a held row offers approve and reject only (T13a) |
| F6, C5 | §3.4, §3.7, T3, §7.1: two approvals, a reject, a changed entry, a core restart, two calls at once | Nobody owned the set: the op took a whole set, T3 tested accumulation, §3.7 recomputed it in the core, and the table stored no definition. A second approval could drop the first server, a reject could not remove one, and two calls could land out of order. → the host owns the set; `dynamic-add` / `dynamic-remove`, one at a time per session (§3.3 rule 7, §3.4); `capabilities.dynamic` carries fingerprints; invariant 15; case I1.13 |
| F7 | §3.6 step 3, §3.7 key, §3.16 | One key per repository could not hold a name defined in two folders (approving one made the other "changed" for ever), and a file above the repository matched no session. → the key is per file and name (`file_key`), `folder` is part of approve and reject, and such a name never connects live (§3.7, §7.1); case I2.16 |
| F8 | `guardSession`, §3.11, `/reload-plugins` | Holds for a server added after launch. The "∪ dynamic names" term mixes two facts measured apart. → LF9, with `reconcileSession` after every reload as the fallback |
| F9 | §3.4 `auth-callback`, §3.11 `auth`, on/off | Three paths reached `reconnectMcpServer` or a switch-on without the guard: a sign-in arriving in another session, the callback (inside the host), and off-then-on. A changed definition could start unapproved. → `guardedReconnect` and `mayEnable` are the only ways (§3.7); `auth-callback` only submits (§3.4); invariant 14; case I2.19 |
| F10 | §3.4, §3.11, §7.4 | The two reload flags together were never measured and had no fallback. → `refuseIfBusy` dropped; Agetor reloads only with no turn open (§3.4) |
| F11 | §7.1 "entry removed" | The cell promised "stays until restart", which nothing measured. → reworded, LF14 |
| F12, F13, C2, C12 | §3.11 `toggle`, §7.2 on/off row | Two cells nothing delivered: at account scope the switch would be stored under the neutral folder and reach no task; on a backup it would never reach the first account. → on/off is task scope only, and on a backup it is applied to the first account too (§3.5, §3.11, §7.2) |
| F14 | `auth-start` from every start state of §7.4; §7.3 | `setSdkExtBusy` as "a comparison, no timer" could not release a session when the hold ended, and a session held by an abandoned sign-in looked "busy", so an approval waited for a turn end that never came. → setting and clearing run the idle review; the expiry timer is in the core; propagation uses `turnOpen`, not `isIdle` (§3.11, §3.18). No cancel route → added |
| F15, C15 | §3.4 detection, §7.4 | An old host and an old `claude` shared one code with different remedies; `ext-cli-too-old` was declared and never used; C15 named the wrong error class. → two codes with their meanings (§3.13), C15 corrected |
| F16, F18, F24, F25 | §3.10, §3.9, §3.5 | hold |
| F17 | T13d "an event not in the catalog is refused" | The catalog comes from a call that may give nothing with hooks off. → static `HOOK_EVENTS` fallback (§3.10); LF12 |
| F19 | §3.11 `settings` | holds; a list read within 2.5 s of an edit can miss it, and the 5 s poll corrects that |
| F20, C9 | §3.10 targets | Claude reads two local files and the plan could edit one: removing a rule that lives in the worktree's file would "succeed" and change nothing. → target `local-worktree`; removing an absent entry is `not-found`; case I3.14 |
| F21, C6 | §3.9, §3.14 | `agetor claude mcp add -H …` would put the header in the CLI's own arguments, the very thing K11 rejects. → the verb refuses those flags and reads from stdin (§3.14). An edit would write the masked `•••` back as the value. → masked or omitted means "keep" (§3.9); case I3.13. Fix round 1: only a mask keeps; an omitted field is removed |
| F22 | §3.9 "the last stdout line that parses" | Breaks on pretty-printed output. → whole stdout first, then the last line |
| F23 | T13b | An unknown confirm shape had no outcome. → `ext-claude-failed` with Claude's message |
| F26 | §3.8 | The comparison used a redacted address on one side (query removed) and a full one on the other, so any address with a query could never match. → both sides compared by scheme, host and path (T1, §3.8) |
| K5 against K6 | §3.2 | K5 rejects one option because it bypasses `${VAR}` expansion, and K6 sent the unexpanded entry through `setMcpServers`. → measured: no expansion (F29); such entries load from the next session only (§3.7 step 3); case I2.18 |
| K7, U2 | §3.6 steps 2 and 4 | The fail-closed path rested on a flag no fact covered. → measured: strict starts nothing (F27). Cost for folders macOS protects added to U2; LF13 |
| Invariant 5 (secrets) | §3.9, T13b, I6.1 | Nothing scrubbed Claude's own error text, and a `--token abc` argument passed redaction. → `scrubSecrets` and the two-argument rule (§3.9, T1) |
| Fingerprint, C5 "a changed definition asks again" | §3.7, T1 | It hashed six named keys, so adding `headersHelper` (a command) to an approved entry changed nothing. → the whole entry is hashed; case I2.17 |
| K13 "level-triggered", approve during a turn | §3.11, §7.6, a core restart | Only `config` survived a restart; an approval made during a turn was lost, and §7.6 promised a "Connect" button no route served. → `reconcileSession` compares rows with what the host runs, at every idle (§3.7); `/claude-ext/session/apply` (§3.13) |
| Assumption: safe-mode edits go to every member | `docs/architecture/harness-stacks.md:691-696`, §3.10 step 1 | Against the repository's rule (safe mode exists so that a backup never receives the first account's hooks and permissions), and the lock redirect made it unbuildable. → reversed: the change stays on the first account and the manager says so (§3.11, §7.2) |
| "No Claude launch without trust" | §3.5 row 3, §3.9 | `session.ts` made its own trust decision outside `claude-trust.ts`, checking one folder where the gate checks every repository of the task. → `isClaudeTrusted`, a read-only export of the gate's own decision, pinned by the gate's test (T8, invariant 13) |
| Delete and archive stop processes before the worktree goes | §7.3, T14 | A child standing in the worktree was invisible to teardown for up to ten minutes. → `claudeExtCloseForTask` from `endHostsOfTask`; §7.3 row; case I3.16 |
| The core never reads inside a task folder in its own process | §3.6, §3.10, T13c | The helpers accept parent folders and the main checkout (no containment check), so the reads are allowed. They cannot list or copy a folder. → `copyTreeIntoTaskDir` owned by T13c; project skills listed through discovery's existing read |
| Account files: no-follow read, atomic write | T6 "a symlink is refused (no-follow)" | The read helper follows a link unless a switch is on, and the write helper replaces the link. → an explicit refusal in every mode (§3.10 step 2); case I3.18 |
| "Only `settings-edit.ts` writes Claude's settings" | `hook-installer.ts:66-79`, `:296` | False as worded: the hook installer rewrites the local file at every launch, and could overwrite an edit. → reworded (invariant 4, T27); one shared path lock (T6) |
| Connection budget of the webview | §3.9 (120 s), §3.15, `docs/architecture/run-panel.md:12` | An install or a Git preview could hold a connection for minutes. → the response budget and jobs (§3.13); one poll and one action in flight (§3.15); case I3.15 |
| Banned identifiers | `usage-sources.test.ts:41`, `:132` | Only the stub task was warned, and `sessionKey` matches inside longer names, in `scripts/` too. → said in §2.3 and in T1, T18, TL1 |
| App events | §3.12, T9 | The plan named `publishGlobalEvent`, the channel the phone's gateway reads. → `broadcastAppEvent`, with a test |
| Static test of invariant 3 | `host/claude-sdk-mode.ts:833` | It would fail on existing code (`applyFlagSettings` sets the effort). → that method is excepted; the CLAUDE.md rule is worded narrowly (T3, T27) |
| Partition: no file twice in a wave | §4 Owns lines, §6 | No collision. Three barriers were red: the CLI's client calls landed a wave before their routes (`route-policy.test.ts:641-659`); the driver passed `extHold` a wave before the launch input declared it; three tests pin the migration list. → T17 moved to wave 5; the launch input moved to T2; T5 owns those tests |
| Every task has a "wired by"; every criterion a producing task | §4 table, §1 | T27 and T28 are documents and the gate (nothing to wire). The "5 s after a launch" read and the delete/archive close had no caller. → `claudeExtSessionLaunched`, `claudeExtCloseForTask` (§3.18, T14) |
| Same-wave tasks code against pinned interfaces | §3.18 against wave 3 | Approvals, the census, notices, the readers and the runner had no pinned interface, so eight parallel tasks would each invent one. → added to §3.18 and owned by T1 |
| Things the plan names exist | `spawnThroughCore`, `probeCwd`, `dropSession`, `gateStackMemberRoots`, `mirrorStack`, `resolveTrustKey`, the mirror modes, the fake driver's early return | Two were private in files no task owned. → T3 owns `host/claude-usage.ts` for the export; T8 moves the neutral folder into one shared helper. The fake driver returns before `spawnClaudeOnHost`, so existing fake-driver tests never reach the new call |
| Anchors | 62 `file:line` anchors against `10a894b8` | None wrong; four off by one line → corrected in §2.1 |
| `add-json` (§3.9) | run on 2.1.348 | It refuses an existing name (F31), so an edit stays remove-then-add; it refuses stdin when the environment marks a Claude session (F30) → the runner removes inherited `CLAUDE*` variables; case I3.17 |
| Dictation pins | `dictation-fields.test.ts:53`, `:992`, `:1105` | Pins are per file, so a microphone in any manager form would make four wave-5 tasks edit one test. → no manager field has a microphone (§3.15, T19a) |
| U1 | `classify` rows 4 and 5 | Approved in one of Claude's files and rejected in another had no winner (approved matched first). → rejected wins (§3.7) |
| U3 | step 0, `guardSession` | The switch turned the launch hold off but the reload guard still held. → both ask `holdSwitchedOff()` |
| C3, U4 | T20 "an intent never acts by itself", E3.6 | E3.6 said `/reload-plugins` reloads at once. → it opens the confirmation (T25, E3.6) |
| C13 | §3.14 against §3.13 | No verb for the census, parked requests, the sign-in callback or "Apply now". → added |
| Left as is, with the reason | N17's "a stale census misses a plugin installed in a terminal" | Covered by the live feed: the first session after the install records it and offers "Restart session" (§3.8). An older-build host that keeps unapproved servers is stated (§7.1, §8) rather than force-restarted, because nothing may end a working agent |

## 11. Execution record

### 11.1 Preflight

Walked cold before any code was written. Line anchors in §2.1 are from `10a894b8`; the base is `df11fbb9` (PR #342 at `4888bd2a` plus `main` at 42aaa33e), so anchors drift by a few lines and every task finds its place by symbol name.

| Check | What was walked | Found |
| --- | --- | --- |
| Tasks own files | every "Owns" line per wave | no path twice in a wave. `scripts/test-ci.ts` has one owner per wave (T4, T8, T3, T10, T26) |
| Open questions | §8 | U1–U4 are built as written. LF8–LF14 are settled by TL1 in wave 1 |
| Wiring | §4 "Wired by" | T14 and T16 share wave 5, and T14 imports `claude-ext/index.ts`, which T16 creates → change E1 |
| Acceptance | §4, §5 | checkable |
| The plan against itself | F1–F31 through §3.4, §3.6, §3.7, §3.11 | two contradictions → changes E2 and E3 |
| Start states | §7.4 | the drive table exists and every row was replayed against the op table; "Strict launch" needed a guard in §3.7 step 3 → E2 |
| Case ledger | §5 | one row per case |
| Risk tags | §4 | present |
| Owner checkpoints | after wave 6 and wave 7 | recorded when reached |

### 11.2 Changes made by the executor (not ratified by the owner)

| # | Change | Reason |
| --- | --- | --- |
| E1 | `src/bun/claude-ext/index.ts` (composition) is built at the end of wave 4, as T16a, before T14 and the routes | two wave-5 tasks would otherwise depend on each other's unfinished file |
| E2 | The host keeps one `held` set: the launch list plus every name a later `hold` op carried, reported as `capabilities.held`. In §3.7 step 3 a name is **wanted** when it is in `held` **or** absent from `status`, the other conditions unchanged, and never on a strict session | a server added to `.mcp.json` after launch is held by `guardSession`, not by the launch; with the rule as written, approving it would never connect it (C5) |
| E3 | When the cached `claude` version is unknown and something would be held, `claudeExtLaunchHold` asks for the version once (bounded) before it falls back to strict | right after a boot the version cache can be empty, and the first task of the day would start with no MCP servers for no reason |
| E4 | Step 3 of §3.7, final wording: a name is **wanted** when the session is not strict, exactly one file of the chain defines it, that entry is `approved`, it holds no `${`, and `status` has no row of that name with scope `project` (Claude already loaded it). It is sent with `dynamic-add` when it is not in `caps.dynamic`, has another fingerprint there, or is absent from `status` | E2 as first written would also have added a copy of a server that a guarded reload had loaded itself |
| E5 | **Approving a changed definition whose old copy Claude loaded itself** (row scope `project`): send `hold` with the recomputed list, then `reconnect`, which starts the file's current definition (F9). Every `guardedReconnect` and every switch-on sends the recomputed `hold` first when the host's hold is not already that list. In another session of the repository, a loaded row whose redacted `command`, `args` or `url` differs from the approved entry's (entries with `${` excepted) counts as a waiting change, and "Apply now" does the same two calls | measured (§11.3): while a connected server's name is in a hold made by `applyFlagSettings`, switching it on and reconnecting it fail with "Server not found", so an approval would have led to an error |
| E6 | The hold-violation check compares with the launch list (`caps.launch.disabledMcpjsonServers`), not with `caps.held` | a hold made after launch can be lifted on purpose |
| E7 | Built-in plugins (`…@builtin`, listed by `claude plugin list` although nobody installed them) are shown with on/off and options only | measured: enable and disable work, uninstall answers `not_installed` |
| E8 | `ClaudeLaunch` gains optional `extHoldReason`, set by `buildClaudeLaunch` from `extHold.reason` and reported in `capabilities.launch.reason` | the host had no way to report why a launch was strict, so `overview.strict` would be wrong after a core restart |
| E9 | `ExtChange` `config` carries optional `reconnect: string[]`: after the guarded reload, `guardedReconnect` runs for each name. An edit of a server sends its name | a reload keeps a connected server on its old definition (F9), so an edited server would keep running the old one |
| E10 | `parsePermissionEntryRaw` (`src/shared/claude-permissions.ts`) accepts bare MCP rules (`mcp__my-server__get`, `mcp__github__*`) | it refused every MCP rule whose server name has a hyphen or that ends in `*`, so the Permissions tab could not add them and the launch cleanup removed them from worktree settings |
| E11 | §3.10 step 2 also covers `local`, `local-worktree` and `project`: an edit or undo of a settings file that is itself a link is refused with `ext-settings-symlink`. Task-folder writes keep the replaced file's permission bits | the atomic write would have replaced the user's link with a plain file, and widened a 0600 file |
| E12 (replaced by O12, §11.8) | A plugin's sensitive options are saved on every account of a stack (each account's own `claude plugin configure`, values on stdin) **that has the change itself**, the person is asked first where an account already holds a secret for that plugin, and the answer names the accounts that did not take them | Claude keeps them in each account's secure storage, which the mirror never copies (§7.2 says options are mirrored): a backup account could never have had one |
| E13 | `HooksResponse.policyOnly`, `PluginOption.choices` and the module `claude-ext/context.ts` (T16a) are added | a company policy that stops the user's hooks could not be shown; four modules needed the `ExtContext` of a scope and no task owned it |
| E14 | `ExtSessions.staleChildren(harnessIds, except?)` and `ExtSessions.childOnAccount(harnessId, acting)` | a manager child kept the old configuration for two minutes after a change made elsewhere; §3.11's "switch on a stack's backup" needs a child of the first account in the task's folder |
| E15 | `ExtChangeResult.note` and `SkillsResponse.problems` | a change that is stored but leaves something to do (sign in again, a switch the first account refused, a skill still off in another file) was reported as plainly done |
| E16 | An approval given during a turn is kept in the server-managed preference `claudeExt:asks` until the session has it | §7.1 asks for it to connect at the turn's end, also after a core restart |
| E17 | An approved server does not replace a running `local`, managed or pipeline server of the same name; a `.mcp.json` entry with an empty name makes the launch strict | both would otherwise let a repository's file take over, or could not be held by name |
| E18 | `closeForTask(taskId, until)`: the task counts as closing until the promise of its whole teardown settles, and gets no session meanwhile. A pipeline parent's teardown closes its steps and helpers too, with the parent's promise | closing once is not enough: an open manager, or a read that loses its host, would start a new child in the worktree that is being removed |
| E19 | A sign-in start keeps its child for 10 s by itself; an op that goes on with a sign-in is refused on any other child; a live session that ends with a sign-in open ends the sign-in, but a connection that is only down (`ConnectionDownError`, still `ext-no-session`) does not | a child retired by a change elsewhere closed between its answer and the caller's hold, and the address led nowhere |
| E20 | The driver hook `sessionEnded`, beside `sessionIdle` | a session that ends says no `sessionIdle`, and the overview would keep showing its servers |
| E21 | An account that is switched off has its children closed once, but the manager may still be opened for it | the user may have to sign in before switching the account on |
| E22 | The webview's read lane has an order (looks at jobs, the open list, overviews), puts a slow read back for a more urgent one at most three times, and gives a read up after 30, 300 and 60 s | first come, first served left "Installing…" on screen for as long as an unrelated `claude plugin list` took |
| E23 | What a launch may start is judged by the launcher's last step, after every wait for an earlier host, not before it | that wait can be long; a server added to `.mcp.json` during it would have started without an approval |
| E24 | A `claude mcp` or `claude plugin` command that runs in a task's worktree is waited for (10 s, then ended) when the task is deleted or archived, and no new one starts there. The three commands of an edit count as one, and the step that puts the old entry back still runs after the rest was ended. Writes to a settings file in that folder are waited for too. Ending a pipeline step or a helper leaves the folder alone, because the pipeline still uses it | a command that outlived the teardown brought the removed folder back, and one cut off between its steps would lose the entry |
| E25 | The Account tab compares the address in Claude's files with the one its helper session reports, and replaces that session once when they differ | a `/login` or `/logout` in a terminal was not seen |
| E26 | A rejected server of a repository comes with the file's own text too, and every confirmation says what a definition runs, `headersHelper` included (`mcpDefinitionNote`) | the approval dialog could show the definition that still ran while approving another |
| E27 | Routes: an unknown task or account is `not-found`; every route that changes something passes the account gate; an undo gates the account its backup belongs to; "Apply now" without a session answers 200 with a note; the server list renews an old duplicate check, at most hourly; a restart whose session could not be checked to be gone is `ext-not-confirmed` | the plan named no answer for them |
| E28 | CLI forms the plan did not list: `--client-secret` and `login --code -` (from stdin), `--folder`, `--scope local-worktree`, `skills create … -`. `--yes` accepts at most three commands a plugin asks for | each covers something the app can do; the cap ends a plugin that asks for ever |
| E29 | `components/claude-ext/common.tsx` holds what all tabs say the same way (failures, "Show file", exact text); number fields are plain text fields that check what was typed | five copies had begun to differ; a browser reports a bad number as empty, so a wrong time limit was dropped silently |
| E30 | `components/claude-ext/focus-home.ts`: when a press takes its own button away, the keyboard focus goes to the row, else to the tab; a field that waits for an answer is read-only, not disabled | the browser put the focus on the page, so a keyboard user started again from the top of the window after every Approve or Remove |
| E31 | An error text (a server's row, a refused switch, reconnect, sign-in or sign-out) is searched for the values of the server's stored definition. Ordinary values of a variable whose name does not say it is a secret (a port, this computer's address, `production`, a system folder) stay readable; in a definition every environment value is masked as before | a program's own error can repeat a secret Claude left out of the row, and masking `PORT=3000` made an error unreadable |
| E32 | A pasted sign-in address keeps its session by itself from before it is sent until the account's other sessions are told | the sign-in's own hold ended first, and an idle session was released in the middle of the reconnect |
| E33 | A press beside the manager's window does not close it; Escape and the close button do | a half-filled form would be lost by a slip |
| E34 | Changes left "for the next session" are remembered by definition, not by number | another server waiting in the place of a dismissed one was not shown |
| E35 | The plugin routes are `/turn-on` and `/turn-off` instead of `/enable` and `/disable` | the phone's invariant test (`remote/it/pairing.it.test.ts`, inv2) refuses any written route with a segment named `enable`; the route was renamed, and that test stays as strict as it was |
| E36 | In a short window the task's notice and the conversation give up height before the message box and the task details; the notice keeps 56 px. Status badges have a border and no tint | the notice pushed the message box off a 640 px window; muted and coloured text on a tint was under 4.5:1 in light |

### 11.3 Facts corrected by TL1 (2.1.350 and 2.1.348)

| Fact | Correction or addition |
| --- | --- |
| F10 | Both reload flags together during a turn answer `reload_plugins_busy` |
| F16 | A rule's `description` is an object `{prefix, emphasis, suffix?}`; `workspaceDirectories` is `[{path, source}]` |
| F17 | With hooks off, hooks are still listed, each `disabled: true`; `events` lists only events that have hooks, `eventCatalog` all 35; a `policy` object says why nothing runs |
| F19 | Permission edits reach a session in 1.1 to 3.0 s; hooks and skill switches show within 60 ms |
| F22 | `plugin list`, `marketplace list` and a `plugin configure` read have no `{command, outcome, message}` wrapper; saving options prints `{pluginId, displayName, saved, unconfigured}`; `installed` also holds `…@builtin` rows with no `installPath` |
| F23 | Two kinds: `failureCode: "command_source_refused"` with `shownCommand {kind: "command_source", pluginId, command, mode, catalogRevision, sha256}`, and `"entry_helper_unconfirmed"` with `{kind: "entry_helper", pluginId, command, archiveUrl, catalogRevision, sha256}`. Exit 1, nothing ran. A stale hash is refused again with `acceptCommandMatched: false` |
| F30 | The marker is `CLAUDE_CODE_CHILD_SESSION`; `CLAUDECODE` alone is accepted |
| new | A launch hold is never lifted on that session. A hold sent by `applyFlagSettings` is replaced by the next one, so `hold` must always carry the whole list. While it names a connected server, off works; on and reconnect answer "Server not found" |
| new | A held project server does not stop the user's own server of the same name: that one loads, scope `user` |
| new | Status rows return HTTP header values as stored, so redaction in `claude-ext-ops.ts` is required; stdio rows omit `env` |
| new | Unknown and held names: `Server not found: <name>`. Unknown request: `Unsupported control request subtype: <subtype>`, `errorCode: "unsupported_request"` |
| new | X5: Claude loads a `.mcp.json` exactly when `JSON.parse` accepts it (after a byte order mark): comments, trailing commas, UTF-16, another case of `mcpServers` and a file with no `mcpServers` start nothing; of two equal names the last one starts; a 1.2 MB file and one with invalid UTF-8 start. So "ok but not JSON → skip" (§3.6 step 1) holds nothing back wrongly. A plugin's bare `.mcp.json` and its manifest's `mcpServers` both load |
| new | X6 (2.1.350): `plugin marketplace add --scope project\|local` declares the marketplace in the working folder's repository; `plugin marketplace remove` without `--scope` clears every scope that folder sees. Run from another folder it answers ok and leaves the repository's declaration, so the remove runs in the task's folder |

No fact the launch design rests on (F3 to F9, F27 to F29) differs, so the fact gate is passed.

### 11.4 Wave barriers


| Wave | Barrier | Review |
| --- | --- | --- |
| 1 | typecheck and `lint:async` clean; `bun test` on `src/shared`, the stub, the mirror, the database, migration, route-policy and guard tests: 3504 pass, 0 fail; `scripts/claude-ext-facts.ts` on 2.1.350, 2.1.348 and the stub: 18 cases as recorded. One test failed once in five runs and could not be reproduced (the failing name was not captured) | one reviewer: 1 must-fix (secrets in escaped JSON arguments and in URL passwords with a raw `/`, `#`, `?`), 8 should-fix, all fixed and re-checked by the coordinator with its own probes. The fixes added `mergeMaskedDefinition`, `claimServerSwitch` and two stub knobs |
| 2 | typecheck and `lint:async` clean; `bun test` on `src/bun/claude-ext`, `src/bun/host`, the stub, `src/shared`, `src/bun/usage` and the trust, commands, hook-installer, model-discovery, task-dir-fs, SDK and route-policy tests: 4315 pass, 2 fail. Both failures are on the untouched base too: `lifecycle.it` "A command moved to the background mid-turn" (alone, same error) and `task-dir-fs` "path is only reached through the stub when disclaimed" (only when run in one process with other files; alone it passes) | one reviewer, two rounds: 1 must-fix (a clone could approve its own servers through a `.claude` submodule) and 4 should-fix, all fixed and confirmed by the same reviewer, who then found one Windows-only path comparison, fixed by the coordinator. Executor changes E10 and E11; new measured fact X5 |
| 3 | typecheck and `lint:async` clean; `bun test` on `src/bun/claude-ext`, `src/bun/host`, `src/bun/fixtures`, `src/shared`, the Claude driver, SDK options, route-policy and guard tests: 4363 pass, 1 fail (`lifecycle.it` "A command moved to the background mid-turn", the same failure as on the untouched base); `task-dir-fs` 62 pass, `scripts` 3 pass | two reviewers, one per half, two rounds. Round 1: no must-fix, 13 should-fix, 5 nits. Round 2 on the fixes: 16 of 18 held, and it found 3 should-fix and 4 nits more. All fixed. The last fixes were read by the coordinator only, not by a reviewer. Executor changes E14 to E17; new measured fact X6 |
| 4 | typecheck and `lint:async` clean; `bun test` on the wave 3 set plus `src/mainview` and every `claude-sdk-driver-*` test: 8656 pass, 2 fail; `task-dir-fs` 62, `scripts` 229, `orchestrator` and `harness-mirror` 220 pass. The failures: `lifecycle.it` "A command moved to the background mid-turn" (as on the base), and once "a plan card answered twice at once" (passes alone, five of five here and on the base; the answer route, which this build does not change, frees the card before the host's record withdraws it, so on a loaded machine both answers can say ok, for one command) | two reviewers, two rounds each. Round 1: 1 must-fix (a child could start in a worktree that was being removed, E18), 7 should-fix, 5 nits. Round 2: everything fixed but one (the read lane's turns), and 1 should-fix more (pipeline steps share the parent's folder; done in T14) and 5 nits. The coordinator made the last fixes (read lane turns, `ConnectionDownError`, `sessionEnded`, forgetting a task once more at the end of its teardown, `claudeExtForgetHarness` never rejecting, an account's recorded servers forgotten with it), each with a test seen failing; no reviewer read these. The first barrier run failed 19 tests: 17 because `orchestrator.test.ts` leaves the fake Claude driver on in the same process (it does so on the base too; it now runs apart), and 2 static guards that did not know the `ext-session` child yet. Executor changes E18 to E22 |
| 5 | typecheck and `lint:async` clean; `bun test` on the wave 4 set plus `orchestrator-claude-ext`, the CLI commands, usage and API client: 9808 pass, 7 fail, each explained: `lifecycle.it` "A command moved to the background mid-turn" (as on the base); three OpenCode kill cases, whose port a core of an earlier, stopped run of the coordinator's still held (it was ended; the file passes); two new `claude-cli` tests read while they were being written (pass); one in `claude-ext/index.test.ts`, because `claude-sdk-driver-ext.test.ts` left its own hooks in the process (fixed; the two files pass together). `task-dir-fs` 62, `orchestrator` with the other fake-driver files 640 pass; `scripts` 228 pass, 1 fail: the list of exclusive test files, which is T26's in wave 6 | two reviewers, three rounds. Round 1: 1 must-fix (the approval dialog showed the running definition while another one was approved) and 10 should-fix. Round 2: no must-fix, 7 should-fix (an edit that could lose its entry, the keyboard focus after a button goes away, and others). Round 3: all held, 1 should-fix and 4 nits more, fixed by the coordinator and read by no reviewer. Executor changes E23 to E30 |
| 6 | typecheck and `lint:async` clean; `bun test` on the wave 5 set plus `claude-cards` and the six new integration files: 10041 pass, 2 fail; `task-dir-fs` 62, `scripts` 230 pass; `orchestrator` with the other fake-driver files 639 pass, 1 fail. The failures: `lifecycle.it` "A command moved to the background mid-turn" (as on the base); the guard on in-process `realpath` calls, which did not list `claude-cli.ts` (an edit made after wave 5's barrier, so commit wave 5 has this guard red; it resolves Agetor's own worktrees folder only, and is listed now); and "createTask + startTask runs to completion" at its 5 s limit with the machine's load near 130 (passes alone, three of three). CI's test job limit goes from 20 to 25 minutes, because the six files add about 85 s to each shard. **Owner checkpoint (screenshots of the manager): skipped, nobody was there to look; not approved** | two reviewers, two rounds. Round 1: no must-fix, 6 should-fix and 12 nits. The integration tests had found two product bugs before (a sign-in by pasted address lost its session; a program's error repeated an environment secret). Round 2: everything confirmed fixed, 3 nits more. The coordinator fixed those (which ordinary values stay readable in an error, the heading reads the newest run again on a change) and added the guard's entry; no reviewer read these. Executor changes E31 to E34 |
| 7 | typecheck and `lint:async` clean. E2E, in Chromium and WebKit, one worker queue: the four `claude-ext-*` specs, `run-panel-header` and `task-card-bounds`, 86 pass, 0 fail (`claude-ext-layout` and `claude-ext-task` again after the last fixes). The whole unit suite with CI's runner (`scripts/test-ci.ts`): 172 of 176 units pass; the four: `lifecycle.it` "A command moved to the background mid-turn" (as on the base); `kill-acp-antigravity.it`, whose port a core of an earlier, stopped run of the coordinator's still held (ended; passes); `server-db-routes` "409 with the running-tasks message" at its 3 s limit under load (the same 16 files pass twice here and on the base); and the phone's inv2 guard, a real one (E35, fixed). A run of every file in ONE process (`bun test`, as in `bun run check`) also found two static guards no earlier barrier had run: `pid-signal-guard` (a local variable named `process` in `claude-ext/session.ts`, renamed) and `test-isolation-guard` (`client.test.ts` did not put the disclaim switch back, fixed). That mode fails on the untouched base too, because some files leave a fake driver on for the real-host tests after them, so CI's runner is the gate. **Live checklist L1 to L7 (owner): not done** | TE4's layout spec found 11 visual defects (contrast, cut text, the notice over the message box), all fixed. One reviewer for the docs (11 corrections, applied) and one for the specs and the fixes, two rounds: no must-fix, 3 should-fix (the notice could become an empty strip; the first fix clipped the task details of every agent kind; a check that could not fail) and 4 nits, all fixed, each new rule seen red when removed. The same reviewer then read the last changes (the heights the layout test asks for, E35 and the two guard fixes) and found two sentences of the docs to correct, nothing else |
| 8 | On the wave 7 commit: typecheck and `lint:async` clean; the whole unit suite with CI's runner, 932 files: 175 of 176 units pass, and the one is `lifecycle.it` "A command moved to the background mid-turn" (run again on the untouched base: same failure, same message); `test:scripts` and `test:remote-protocol` pass; the six e2e specs of the plan, 86 pass, 0 fail. Beyond the plan, every e2e spec of the app: 951 pass, 10 fail, 16 not run after a failure. Run again on both trees, the failing specs fail in other tests each time and at the same rate on the base (`stop-subagent` in WebKit measures two boxes while the panel slides in: 5 of at most 24 here, 3 of at most 24 there; `claude-ask-queued-send`, `app-bar` and `pipelines-*` likewise), and the others pass. `bun run test:win` not run: no Windows machine. Wiring: 3 exports used by tests only, all in `servers-test-host.ts`. The case ledger has every row done but L1 to L7 | no code changed after wave 7 but one comment |

### 11.5 Fix round 1 (review of `5fcab831`)

The review is `code-review.md` (a working file, not in the repository; see the header) and the fixes are mapped in `fix-map.md` beside it. The sections above were corrected where the round made a sentence false; each correction says "fix round 1". `docs/architecture/claude-extensions.md` is the contract.

**Owner decisions (2026-12).**

| # | Decision | Where |
| --- | --- | --- |
| O1 | A change made on a backup account of a stack is for the whole stack, and is asked about first: what the copy would replace on another account is named, and the change waits for that list to be accepted (`ext-stack-replaces`) | §3.11, §3.13, §7.2 (R-M7, S16, S25) |
| O2 | A backup's own values are listed, under "Only on <account>", and can be changed and removed on that account | §3.10, §7.2 |
| O3 | Inherited provider variables are kept in a `claude` command's environment; only the marks of another Claude session go (`CLAUDE_CODE_CHILD_SESSION`, and `CLAUDE_CODE_ENTRYPOINT`, which the SDK sets only when it is absent) | §3.9 (S10) |
| O4 | MCP servers declared in a repository's agent files, and a trusted repository's own hooks, are not held: a documented limit | `docs/architecture/security.md` (S23) |
| O5 | `enableAllProjectMcpServers` in the user's own settings still asks once per server | §3.7 |

**Measured.** X7 on `claude` 2.1.352 (`scripts/claude-ext-facts.ts --only X7`): a command file of the user or the project named `/mcp`, `/plugin`, `/plugins`, `/skills`, `/permissions`, `/allowed-tools`, `/hooks`, `/status`, `/login` or `/reload-plugins` runs. So the run panel sends such a command to Claude instead of opening the manager (`routeManagerSlash`), and the `/` menu lists it in the manager row's place.

**Not measured** (each is built to hold either way, and the stub has a knob for it):

| What | Built as | Stub |
| --- | --- | --- |
| S51: which definition Claude's own callback connects when a server's sign-in completes after its definition changed | the sign-in is stopped, and the server is looked at until the sign-in would have expired and switched off while what runs is nothing the user accepted | `CLAUDE_STUB_EXT_AUTH_CONNECTS` (`old`, `current`) |
| What `plugin configure --values-stdin` does with an empty value (clearing an option) | the empty value is sent; clearing a required option adds a note; an answer whose end was not seen is followed up as a change | `CLAUDE_STUB_EXT_CONFIGURE_BLANK` (`clears`, `refuses-required`) |
| `updateOutcome: "updated"` of `claude plugin update` (`already_up_to_date` is measured on 2.1.352) | `updated` → `changed: true`; anything else but `already_up_to_date` → unknown, counted as made | the stub answers both |

**Ledger.** I3.15 was rewritten: the slow install answers `pending` before its command has ended, which the test asserts by the 202 arriving before anything is installed, not by a time.

**Re-reviews inside the round.** Two read-only re-reviews followed the first and second fix waves. The second found no new must-fix; its should-fixes and nits were fixed in a third wave:

- **The server-edit journal.** Only the newest file of a server counts. A remove drops the server's files however it ends, and a leftover row offers Remove (the CLI's `mcp rm` finds that row without `--scope`). Helper sessions wait for the recovery too, under the same bound, and once it has ended nothing waits. A folder whose parent is missing (a volume that is not mounted) is not gone. Removing an account drops its files.
- **The sign-in guard** asks again, right before it switches a server off, whether the server is still unapproved.
- **A kept secret's destination.** `curl -u :token` is masked. A host after a flag or variable named for a server, proxy, registry, api, remote, upstream or gateway counts as a new address, as does an IP address or a host and port anywhere. Another package, script, module or image under the same launcher counts as another program (`launchedProgram`). `sameEndpoint` reads an entry with no `type` by its keys.
- **The send box.** Enter decides a manager command with any server name. The Send button and the saved messages use the last list read for the task. The routing hold is keyed by task.
- **Old transcripts.** Their chips get the list too.
- **The CLI.** It quotes the marketplace's description and prints one `{added, failed, notTried}` document for a partial `add-json`, which exits 1. It names accounts by label.
- **A secret plugin option.** On a stack, a save whose end nobody saw says which accounts did not get the secret.
- **The stack's copy.** Key-level misses are recorded as `<file>:<key>`, and a change counts only the keys it touched.
- **A skill import.** The shown text comes from the hashed bytes.
- **The atomic write.** It re-checks the target right before a rename that does not follow a link (`mv -h` on macOS, `mv -T` on Linux).
- **The "needs a sign-in" strip** counts only servers with an `oauth` block.

**The third re-review** (of the wave-3 fixes) found no must-fix and three should-fixes, all fixed:
- a Remove during boot recovery was undone; the start now re-checks the file under the account's lock;
- the CLI printed a secret typed in a new command line; it now prints only from the masked definition;
- launchers were missed (`uv`, `pnpm`/`yarn dlx`, `npm exec`, `env`).

The e2e run then found a regression: another version of the same package or image counted as another program. It now counts as the same program.

**Gate of the round (commits `4088bc3f`, `0ff89a8d`):**
- `typecheck` and `lint:async` are clean. `test:scripts` passes 222 (37 skipped); `test:remote-protocol` passes 134.
- `scripts/test-ci.ts`: 174 of 176 units green.
  - The batch holding `server-db-routes.test.ts` failed because the new discovery test deleted the shared database folder. That was fixed in `0ff89a8d`, and the batch then passed 275/0.
  - `host/lifecycle.it.test.ts` 7.2 "Stop one tab x a command moved to the background" also fails at `5fcab831`: pre-existing.
- e2e (claude-ext-*, quit-choices, run-panel-header, task-card-bounds, dictation): 241 of 244.
  - E2.2 (×2) was the version regression; after the fix, account and quit-choices pass 40/40, and layout, slash and task pass 48/48.
  - The dictation R7-M1 row 3 on WebKit passes alone.
- `scripts/claude-ext-facts.ts` on the stub gives 20 cases as recorded. The script now also knows the repository's stub by its path, so X7 and F29 are skipped there.

### 11.6 Fix round 2 (review of `e59219d4`)

The review is `code-review-2.md` (a working file, not in the repository; see the header) (3 must-fix, 25 should-fix, 14 nits). The finding map, its sibling sites, gate tables and the status of each finding are in `fix-map-2.md` beside it. `docs/architecture/claude-extensions.md` is the contract.

**Owner decision (2026-12-17).** O6: a command of the user's or the project's own named like a manager command (`/mcp`, `/skills`, …) wins, and the message box says so. Its row in the `/` list says whose command runs, and Enter sends it with a notice (R2-S17).

**What changed.**

- **A change on a stack is asked about before it is made (R2-M1, R2-S1, R2-S2).** The question is computed on the first account's files as the change will leave them, the plugin registries included. A second look right after the change holds the copy if it would replace something nobody accepted. The copy that follows brings only what the change touched. Every answer says what another account kept (`mirrored`, `kept`, `note`), undo too.
- **The sign-in guard (R2-M2, R2-S4, R2-S5).** A look that cannot judge decides nothing and keeps guarding. Approve and Reject make an older look worth nothing. An open guard keeps the headless core from idling out.
- **A server edit that outlives its core (R2-M3, R2-S6).** The journal records the `claude` commands of the edit, and one that is starting. A recovery waits for them, ends a survivor only through `endVerified`, and keeps the file when it cannot tell. An old file that names no repository is resolved or kept.
- **A kept secret's destination (R2-S7, R2-S8).** A version is dropped only from the word a launcher runs. A `user@host` is an address. An unknown option is read both ways.
- **The CLI (R2-S9, S10, S18, S19, S20, S24).** No typed secret is printed, web addresses are checked before they are offered as links, and `--yes` prints what it accepted. `mcp approve` still prints the entry with its values on purpose: what is approved is what is seen.
- **Discovery (R2-S11, R2-S12), measured on `claude` 2.1.352 without a prompt.** Project skills and commands load from every folder between the task's folder and the top of its repository (of the worktree, in a worktree). The main checkout's `settings.local.json` wins over the worktree's.
- **The window (R2-S3, S13 to S17).** The focus starts on each question's own Cancel, Tab never leaves the top layer, a long look no longer holds the next one, and a request whose answer was lost names what it was for.
- **The launch hold asks for the CLI version fresh (R2-S23)**, so a version-manager shim that now runs another `claude` is not judged by the last one.

Docs (R2-S21) and §3.6 and §3.16 above (R2-S22) were corrected.

**Re-review inside the round.** One read-only re-review of the must-fix code found 3 must-fix, 7 should-fix and 5 nits in the round's own fixes (a skill create asked about the whole account; an accepted plugin install was held because two rows had one text; a bare-name plugin switch was not copied but said it was). All were fixed with tests seen red first. Those last fixes and the nits were read by the coordinator only, not by a reviewer.

**Left as they are.** Undo of an accepted stack change does not bring back the backup's replaced entry (Restore does). A backup edited in the milliseconds between the second look and the copy taking its lock is not seen. A project server put back by a recovery lands in the branch that is checked out then. A backslash in an unquoted pasted command is read the POSIX way, so a Windows UNC path loses its backslashes: an owner call. A harness-stack swap still replaces a backup's held entry without asking, as before this build.

**Not measured.** Whether `claude` reads `enabledMcpServers` as the manager does; whether `/reload-plugins` lets a plugin skill take the name of a skill the project has (review question 2).

**Gate of the round (final tree).**

- `typecheck` and `lint:async` are clean. `test:scripts`: 259 tests, 0 fail, 37 skipped. `test:remote-protocol`: 134 pass.
- `scripts/test-ci.ts`: 940 files, 22193 pass, 0 fail, 80 skipped. `host/lifecycle.it.test.ts` passed this time.
- e2e, every spec, Chromium and WebKit, 5 workers: 934 pass, 22 fail, 25 not run after a failure, 1 skipped (`board-delta-push`, skipped before this build). The machine's load reached about 125. The 15 files with a failure, run again whole with 2 workers: 187 pass, 1 fail. That one, `claude-ask-queued-send`, then passed six of six alone. It is the flake recorded in wave 8 on the untouched base too, and this round does not touch the queued-message code. So every test of the suite but the skipped one passed at least once.
- Not run: `bun run test:win` (no Windows machine), and the owner's live checks L1 to L7.

### 11.7 Fix round 3 and the merge with `main` (review of `cfe22fce`)

The review is `code-review-3.md` (a working file, not in the repository; see the header) (3 must-fix, 16 should-fix and nits). The finding map, its sibling sites, gate tables and the status of each finding are in `fix-map-3.md` beside it. `docs/architecture/claude-extensions.md` is the contract.

**Owner decisions (2026-12-18).**

- O7: taking back (undo, remove, switch on again, uninstall) something that had replaced a backup account's own entry gives that account **its own saved entry back**, and the answer says so (R3-M2).
- O8: `origin/main` (`12ad5f07`) is merged into the branch in this step, as its own merge commit after the fixes. Nothing is pushed.
- O9: an unquoted Windows network path (`\\server\share\…`) in a pasted command keeps its backslashes. Nothing else in the paste rules changes.
- O10: a harness-stack swap stays as it is: it cannot ask, and it replaces a backup's held entry (Known limits).

**What changed.**

- **A copy never switches on what it does not bring (R3-M1).** A plugin's switch and a marketplace's declaration reach a backup with their record and files, or are left out and named.
- **Taking a change back on a stack (R3-M2, O7).** The mirror gives back a backup's own saved entry when the first account's goes, and an undo does so also where the first account had another value before the change. A value the mirror wrote is no longer called the backup's own.
- **Fewer and truer questions on a stack (R3-S1, S2, S3).** A partly merged value is asked about only when a part of the account's own would be lost. Registry deletions are predicted. A change of one plugin leaves every account's `plugins/data` alone.
- **`claude mcp` commands that outlive their core (R3-S4 to S6).** An edit, a Remove or an Add waits for an earlier command of that server, ends it through `endVerified`, or carries it on or refuses when it cannot tell. A plain Remove and Add leave a trace too. A sign-in does not start on what could not be compared later.
- **The note about kept secrets (R3-S7, S8, S9).** A shell's options after `-c`, a launcher behind a wrapper's own words, and a quoted command line count. A version or a person's email no longer reads as an address, and "now starts another program" is said only under a known launcher.
- **Discovery and hooks (R3-M3, S10).** A task not started yet is offered what its worktree's top level will have. The Hooks tab takes the file that wins from the one order of settings files, measured for `disableAllHooks` on `claude` 2.1.352 without a prompt.
- **One undo for a switch in two files (R3-S11).** Both files go back, or neither.
- **The window (R3-S12, S13, S14).** Tab stops only at what is rendered, a question stays above dialogs that open or are raised under it, and a list that did not come, came in part, or belongs to a session without MCP servers never sends a manager command to Claude.

**Records an earlier version wrote (found in the re-review).** Released versions renew a mirrored key's recorded hash over whatever the value holds, a backup's own additions included. The first copy by this build would have taken those additions for the stack's and removed them. The mirror now also records hashes of the parts it wrote. A record without them is compared once with the first account and the saved original, and what neither has stays. Three rules follow, chosen by the executor and **not approved by the owner yet**:

- E37 (reworded in fix round 4, R4-S12): a part (a member of a settings object, an install record beside another, a marketplace's `autoUpdate`) or a skill switch that the first account dropped between the last copy by an earlier version and the first copy by this build that brings that file stays on the backup and is saved as its own, since it cannot be told from the backup's addition. Not so for an address, a command or the only install while the entry is unchanged, nor for a part equal to the saved one.
- E38: where the first account and the saved original both have such a part with other values than the one in place, the one in place counts as the stack's and is replaced. Since fix round 4 only while the backup changed nothing in the entry.
- E39: where there is no saved original and an option's value is no longer the first account's, it is asked about and saved as the backup's own, although it may be an old value of the stack. The safe side, once per upgrade; `harness-stacks.md` (Known limitations) says what follows, and what going back to an earlier version and forward again can leave behind. The exceptions of E37 hold here too, but an address is asked about once Claude has refreshed that marketplace (1.3.0 recorded the time of the refresh with it).

**Re-review inside the round.** Three independent readers checked the fixes. The mirror took three rounds: the first lost a part a backup had added itself at the second copy, and the second still did so for records of an earlier version. Every defect was fixed with a test seen red first. The last mirror code was compared with a model over random edits, copies, undo and Restore. The second rounds of the journal, the parser and the window were read again too.

**The merge with `main` (`12ad5f07`).** A merge commit of its own. What needed more than choosing a side:

- `main` has a task's "stopping" gate, which could leave a message of a session restart waiting: `restartClaudeSession` looks at the queue again at every exit.
- `main` gives Git the AgetorGit permission only inside a request of the app. The answers Git gives the manager (session folders, the repository key, approvals, requests that share a read) are kept apart per permission, and the lookup for a task not started yet runs under its caller's.
- `main` removed the setting for how long idle sessions stay: they stay until their task is in Done. The tests of held idle sessions move the task to Done instead.
- `main`'s new run panel keeps the extensions button on every tab and the notice on the Conversation tab; its **Waiting for you** bar leads to a request of a server too.
- Work outside a request has no AgetorGit permission, so on a macOS-protected or removable volume Git can fail to name the repository. What that did to a launch was R4-M5; since fix round 4 the repository Git named before is used (§11.8).

**Left as it is (Known limits in the contract).** The swap (O10); undoing "off" then "on" does not bring a backup's own switch back; a backup's own skill folder or `CLAUDE.md` comes back through Restore only; a wrapper with no known launcher gives no note; a `.agetor-tmp-<uuid>` folder can stay in a repository after a crash.

**Test repairs outside the findings.** Two tests of `main` failed now and then, and neither points at a product defect: `server-db-routes.test.ts` read the count of active runs while a start still held its claim (it counts twice then), and `codex-limit.test.ts` failed every day between 15:00 and 16:00 UTC, the hour after the "3:00 PM" in its text. `lifecycle.it` "Stop one tab x A command moved to the background", recorded in several waves as failing on the base too, is neither flaky nor broken: it fails where `BASH_DEFAULT_TIMEOUT_MS` is inherited from a session Agetor started, and passes without it.

**Gate of the round (merged tree).**

- `typecheck` and `lint:async` are clean. `test:scripts`: 231 pass, 37 skipped. `test:remote-protocol`: 134 pass.
- `scripts/test-ci.ts`, 955 files: 22865 pass, 0 fail, 80 skipped, at `58151578`, the last commit that changes code or tests.
- e2e, every spec, Chromium and WebKit, 4 workers (987 tests, at `cf7389dc`): 974 pass, 6 fail, 4 not run after a failure, 3 skipped by their own condition. The machine was under a heavy load of macOS's own services (up to 540), so the failures were run again. 982 of the 984 that run have passed on this commit. The other two fail in the same way, three of three, on `main` at `12ad5f07`: `harness-auto-enable.spec.ts` (its toast is not seen) and the light case of `stop-subagent.spec.ts` "a tab is stopped alone" on WebKit (the strip is wider than the panel).
- Not run: `bun run test:win` (no Windows machine), and the owner's live checks L1 to L7.

### 11.8 Fix round 4 and the second merge with `main` (review of `e0d157f6`)

The review is `code-review-4.md` (a working file, not in the repository; see the header) (7 must-fix, 30 should-fix, 17 nits). From this round on there is one ledger for the branch, `findings.md` beside it: one row per path, with its regression test, the saved red output (`red-4/`), who read the fix, and its state. `docs/architecture/claude-extensions.md` and `harness-stacks.md` are the contracts.

**Owner decisions (2026-12-18).**

- O11: the stack copy keeps its present design and is finished: every entry both sides can write is judged part by part, by one rule, and a randomized model test is committed. If another review finds a must-fix there, the other design is taken: a change of the manager never replaces a backup's own entry.
- O12: a save or a clear that would replace or delete a plugin secret already set on a backup account is asked about first, also when Agetor set it earlier (it cannot tell). This replaces E12.
- O13: Remove of a rule, a folder or a hook gives a backup its own saved entry back like Undo does, once the first account has nothing left of that setting. While others are left, the answer says that the entry is saved and not back.
- O14: `origin/main` (`432182aa`) is merged in this step, before the fixes. Nothing is pushed.
- O15: the Codex settings table, wrong on `main` too (R4-S14), is fixed here.
- O16: O9 also holds for a Windows network path inside a longer word (`--dir=\\srv\share`).
- O17: the must-fixes that a reader found in the stack copy inside this round, all fixed, do not set off O11. The design stays and goes to review. If that review finds a must-fix in it, the other design is taken.

**Three rules, because these mechanisms came back in three reviews.**

1. *Stack ownership.* What the backup's user set is never lost, replaced or given back changed without the answer saying so, and a value of the stack's is never called the backup's own or saved as its original.
2. *Could not tell.* A lookup or a read that failed decides nothing. It is not "not stored", "not in a repository" or "no copies".
3. *The kept-secret note* comes when the program that gets the secret changed, through any nesting of launchers, and claims only what changed.

**What changed.**

- **The stack copy (R4-M1, M2, S2 to S7, S12 to S14).** Every object in a merged file is judged member by member (`ownIn`), by the copy, its question, the preview, the swap and Restore alike; the kinds "judged whole", `onlyLess`, `namesWithin` and `unsureParts` are gone. What replaced a backup's own part is saved beside what was saved before, a part the stack withdraws goes or is said to stay, and an equal value the account set itself is its own. A plugin's switch goes only where its files arrived, a half-written registry is not an arrival, and files a record on the backup still needs are not deleted. A store of originals that cannot be read stops the copy of that file instead of counting as empty. A copy notes what it is about to write, so one cut short is recognized. The Codex table is saved and given back in either way of writing it, and one name is never both a key and a table. One function (`endOf`) decides when a saved original may go, by comparing values: the backup has it back, or has another value of its own in its place, and then that is said. Restore names what it could not put back, which stays saved. `harness-mirror-model.test.ts` plays random histories of edits, copies, undo, swaps and Restore against a small model (120 at each run, 28,800 before the merge) and prints the seed and the shortest history that fails. `harness-mirror-promise.test.ts` plays more kinds of event (a change of mode, a failed or stopped write, a value that changes type, both Codex forms) and checks the rule on marked values: 4,000 histories before the last fixes and 1,000 after them, and as many of the older model after them. The first copy of 4,000 keys went from 7 s to 0.4 s.
- **Taking back, secrets and answers (R4-M3, M4, S1, S8 to S11, S15, S16).** The copy is judged per account: one account's own newer entry does not cost the others the change. A change the first account had already is copied all the same. An undo names an account that left the stack. A secret goes only to an account that has the change. The stack routes no longer answer a hash of an account's value. The copies of settings files go with a removed account.
- **Git that could not tell (R4-M5, S16, S20 to S22).** The lookup now says *outside*, *elsewhere*, *broken* or *unknown* instead of one `null`, and each caller decides on each. The repository Git named last is kept per folder (`claudeExt:repos`, the 200 last used), so a launch outside a request of the app still finds the approvals. Where Git never named it, no MCP server starts, the task says why, and a change is refused instead of made in the wrong place. A journal file that cannot be read is not "no file". §4's acceptance of T8 (`resolveRepoRoots` gives `null` outside a repository *or on a git error*) no longer holds.
- **The launch hold is asked last (R4-M6).** Nothing waits any more between reading `.mcp.json` and starting the process but the start itself.
- **Sessions (R4-S23).** A restart that could not be confirmed can be tried again, two at once are one, and the text says that Claude works only when it does.
- **The window and the message box (R4-S24 to S27).** The notice, the dot, the count and the tooltip come from one list. A press that waits for a look acts on what was pressed, or says that it did not. A dialog brought to the front keeps its scroll position, and the last one to close gives the focus back. A launch with several repositories is offered what such a task really gets.
- **Parsers (R4-S17 to S19, S28, O16).** The note follows launchers inside launchers and says what moved, not more. Secrets set inside PowerShell, Python, Node and `cmd` lines are masked. Typographic dashes and quotes are read, or named in the refusal.

**Found in the round itself.** Four readers who wrote none of it tried to break the fixes, each on one part. What they and the owners of the fixes found has its own rows (`R4-X…`, `R4-Y…`, `R4-Z…`, `R4-K2-…`, `R4-T2-…`, `R4-T3-…`). The ones that weighed most, all fixed in the round:

- *The stack copy (R4-K2, R4-K3, R4-K4: three looks, must-fixes in each).* A change to safe mode, or an entry the first account may no longer copy, dropped a saved original. After one failed write, the next copy took the backup's own value for the stack's. A saved original now leaves the store in one place only, and only when the backup has it back or has said another value in its place. The second and third look found what one failed write at the wrong moment could still do: a part that waits for the stack's next entry, or that goes back while another stays saved, was lost, and the stack's value could be saved as the backup's own. The cause is that the file, the saved originals and the records are three writes; the note a copy leaves first now covers each order of them. The reader's own histories, in which about half of the copies fail or are cut, come out clean on the final code (about 25,000 such runs).
- *The launch hold (R4-Z1).* The hold itself decided on a `.mcp.json` it had read before it waited for Git.
- *Git (R4-Z rows).* A plain folder was blocked where no Git is installed, a Git older than 2.36 was taken for a broken repository, a repository remembered from before could grant by its name, and a rejection was lost while Git could not answer.
- *Masking (R4-Y rows).* A secret in a `cmd` line showed after the parser had changed.
- *Secrets and answers (R4-T2, R4-T3).* A secret was sent to an account that had left the stack while the save ran, and "Nothing was changed" was said after a backup's own rule had been replaced.

**Left as it is.** The rows marked *accepted* in the ledger, each with its reason, and the [known limits](../architecture/claude-extensions.md#known-limits) the round added:

- After a stack is reordered between a question and its answer, only a plugin secret is refused. Any other change goes to the new first account, whose own entry is replaced without a question.
- A value with an apostrophe inside a quoted `bash -c` line can show its tail in the list of servers.
- A change made in a folder whose Git is broken, and that Git never named before, stays with that folder.
- An entry that 1.3.0 copied and the user edited in part before this version can lose that edit at the next copy.

**Gate of the round (at `569d355f`, the last commit that changes code or tests).**

- `typecheck` and `lint:async` are clean, and the web and core bundles build. `test:scripts`: 231 pass, 37 skipped. `test:remote-protocol`: 134 pass.
- `scripts/test-ci.ts`, 961 files: 23708 pass, 1 fail, 80 skipped. The one is "real tmux on a private socket" in `src/bun/legacy-tmux/processes.test.ts`, which the branch does not change: a process that had not yet become its command when its identity was read, so it was left alone, as it must be. Alone it passes six of six, here and on `main`.
- e2e, every spec, Chromium and WebKit, 4 workers (999 tests): 982 pass, 7 fail, 7 not run after a failure, 3 skipped by their own condition. The seven files were then run again whole with 2 workers: 61 pass, 1 fails. That one, `harness-auto-enable.spec.ts` (its toast is not seen), fails in the same way on `main`. The other six are about time under load (a text shown twice for a moment, a health answer after 508 ms against a limit of 500 ms, a card that came too late), and each then passed three times out of three in every browser it runs in (24 of 24).
- Two older test races that this gate showed are repaired (R4-G1, R4-G2).
- Not run: `bun run test:win` (no Windows machine), the packaged app, and the owner's live checks L1 to L7.

### 11.9 Fix round 5: design B (review of `efa9ce51`)

The review is `code-review-5.md` (a working file, not in the repository; see the header) (1 must-fix, 2 should-fix, 1 nit). It was partial: the webview outside the composer, the CLI and the server edit journal were read lightly. The rows are under "Round 5" in `findings.md`, with the red output in `red-5/`.

**Design B is taken (O11, O17).** R5-M1 is a must-fix in the stack copy, the mechanism with must-fixes in every review since the first. So the part-by-part saving was not patched again. Instead, **a change made through the extensions manager never replaces a backup's own entry of a merged file**:

- The copy after such a change, and its dry runs, pass `keepOwn` (`MirrorOptions.keepOwn`, `mergeJsonDoc` in `harness-mirror.ts`; set once in `realDeps` of `account-write.ts`).
- What the backup has of its own that the stack's value would replace is left as it is. It is not recorded and not saved, and the answer names it in `kept` (`copied: false`). An own whole value that equals the stack's is left unrecorded as well.
- An own on/off switch of a server stays. The first account's opposite switch is not written beside it. The answer names the account's own switch (fate `own`).
- A value that Agetor 1.3.0 recorded whole, where Agetor cannot tell what is the account's own, also stays. The note says Agetor cannot tell, instead of calling it the account's own (fate `unsure`).
- Nothing is asked about merged entries any more. The questions about a backup's own skill folder and a plugin secret (O12) remain.
- Only the stack's Save and a swap replace such an entry. They save it first, as before. The give-back (O13), Restore and the undo `giveBack` work for what they replaced.
- Unratified scope note: design B covers the merged entries, the mechanism of the findings. Skill folders are still replaced after a question and saved for Restore; they are never given back automatically.

Left for the owner: R5-M1j. A Save or a swap still saves a `permissions` or `hooks` value that the backup's user had edited from the stack's as one part, the stack's rules of that time included. They come back when the first account later has nothing under the key. Judging those two keys per rule would close it; it is named in the known limits.

**What else changed.**

- R5-S1: `putTomlBack` puts every Codex `config.toml` entry back at once and checks the file once. Only when that check fails does it go key by key, yielding between keys. Restore uses it too, and the `removeTop` backstop parses once. In the review's case (200 servers, 1,000 projects) the copy went from 3.66 s to 174 ms and Restore from 3.46 s to 133 ms.
- R5-S2: every one of the 13 guards has a test that goes red when that guard alone is removed. They were proven in scratch worktrees: `account-write-guards`, `settings-edit-guards`, `plugins-guards` and `known-repos` (the last is the file's first test file).
- R5-N1: a 30 s limit for the chunked-list test of `task-dir-fs.test.ts`.
- Older tests that pinned the ask-and-replace behaviour were reworked (43 in `stack-copy.test.ts`, 6 in `skills-stack-undo.test.ts`, 3 in `account-write.test.ts`). Where the rule after a replacement had to stay covered, a Save now makes the replacement. Where design B removes a case, the test asserts the design B outcome. No test was skipped or deleted without its replacement.
- `harness-mirror-promise.test.ts` now also plays copies with `keepOwn` and checks that each of them asks nothing and replaces nothing of the account's own. It goes red when the branch is disabled.
- The rework found three faults in the first version of design B, all fixed in this round (R5-X1 to X3): a kept switch named by its opposite, a 1.3.0 value called "its own", and an update said to have reached an account that kept its own record.

**Gate after the last edit of round 5** (nothing committed; the next code review reads the working tree against `efa9ce51`):

- typecheck and `lint:async`: clean. `test:scripts`: 268 pass, 0 fail. `test:remote-protocol`: 134 pass, 0 fail. `test:win`: not run, no Windows machine.
- The whole unit suite with CI's runner (`scripts/test-ci.ts`), 967 files: 23722 pass, 17 fail, 80 skipped. All 17 came from variables this machine's own Claude session exports, which CI never has. With them removed (every `CLAUDE*` variable, `BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS`), the four failing units pass: `claude-stub` 65 of 65 (`CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`), the two batches of 16 files 408 of 408 and 612 of 612 (`CLAUDE_CONFIG_DIR`), and `host/lifecycle.it` 21 of 21 (`BASH_DEFAULT_TIMEOUT_MS`, as §11 already records).
- E2e, Chromium and WebKit, CI's worker count: the five `claude-ext-*` specs, the three `harness-stack-*` specs, `run-panel-header` and `task-card-bounds`, 126 of 127. The one is WebKit "E2.3 /plugin install in a task…", whose manager window did not show within the 1 s of its retry under the full run; alone it passed three times out of three in both browsers. Nothing of this round reaches that path.
- The ledger: one open row, R5-M1j (the owner's).

### 11.10 Fix round 6 (review 6 of fix round 5, on `efa9ce51`)

The review is `code-review-6.md` (a working file, not in the repository; see the header) (1 must-fix, 5 should-fix, 2 nits). The rows are under "Round 6" in `findings.md`, written before any edit, with the red output in `red-6/`. Each fix's test was run against the code the review read (or with the fix's line taken out) and went red on its assertion.

**R6-M1, by the rule, not one more case** (family "answer says what changed", fifth review): an account counts as not having the change only for an entry the change is about, a key `counted` names or, for a kept own server switch (fate `own`), the first account's opposite switch (`oppositeSwitchKey` in `harness-mirror.ts`). Every other kept or "cannot tell" entry is skipped in `copyToStack`, as a kept entry with no fate already was. Fates `absent` and `kept` still count for any change: a plugin the copied settings switch on that an account could not be given. The `own`/`unsure` branch's own `without.add` (R6-S1b) is gone; the one add of the `counts` branch remains. A grid in `stack-copy.test.ts` pins it: fates own, unsure, no fate and absent × about the change and unrelated, each cell asserting `copied`, what is named, `reached` and `wrote` (P1 and P2 are two of its cells), plus the two readers of `reached`/`wrote`: a plugin's secret is saved on the backup (`plugins.ts`), and the undo record names it (`settings-edit.ts`).

**What else changed.**

- R6-S1a: `stack-copy.test.ts` "R6-S1a (P4)" pins `upserts.splice` of the kept-switch branch. R6-S1c: the undo's `copied &&` stays (a change the first account had, whose copy replaced an equal part, still reaches it); `settings-edit-guards.test.ts` "R6-S1c" pins it with a stand-in copy, and its positive control drops the original once the copy reached everyone.
- R6-S2, R6-S3: `harness-stacks.md`, the `MirrorOptions.keepOwn` jsdoc and `claude-extensions.md` say what each kept entry gets (no fate, `own`, `unsure`), that "cannot tell" comes on any part the first account changed since 1.3.0, edited or not, and that the stack's Save ends it (also a new Known limits row). The note itself is unchanged.
- R6-S4 (R4-S16's rule): the server edit journal compares homes by folder key (`sameServersHome`, `folderKeyOf` in `settings-files.ts`, the key the settings backups use) in `keyOf`, `sameServer`, `recoverOne` and `servers.ts` `moved`. Removing an account keeps a user or local copy of a folder another account still uses (`claudeExtForgetHarness` passes `others`; when the accounts cannot be listed, every copy naming a folder stays), and a start puts it back through that account (`recoverServerEdits`' new `accounts`; a failed listing keeps the file). Tested in `server-edit-journal.test.ts` and, through both entry points, `index.test.ts`.
- R6-N1: a kept own switch leaves no empty list of the other kind on the backup; two older expectations in `stack-copy.test.ts` that pinned the empty list were updated for it. R6-N2: the toml-cost test asserts the saved original and Restore's line.
- R6-S5: the guards of fix round 4's server edit journal and two of its webview guards have tests, written by an agent that wrote none of the fixes and checked by breaking each guard alone: `server-edit-journal-guards.test.ts` (a to h), `RunPanel.waiting-said.test.tsx` (the waiting dot's `waitingSaid`, through the real RunPanel) and `dialog.focus-fallback.test.tsx` (`preventScroll` on the fallback focus). One part of (e), a failed `lstat` ordering a file as the newest, cannot be made to fail for one file alone with real permissions, so that test injects an EACCES from `lstatSync` for one path.
- This round's own new guards, generated from its diff, each red with that guard alone broken (`red-6/R6-round-*.txt` and the rows above): the `counts` clause and its opposite-switch part, the `absent`/`kept` filter (each fate separately), the `counts` branch's `without.add`, R6-N1's delete and its "the backup had the list" clause, `oppositeSwitchKey`'s bounds, `dropEditsOf`'s home check and `others === null`, `recoverOne`'s sharing account, its kind and self filters and its failed listing, `sameServersHome`, `keyOf` by folder key, and both `index.ts` wirings.
- No test was deleted. Two expectations of `stack-copy.test.ts` changed on purpose (R6-N1: no empty list left behind).

**Gate after the last edit of round 6** (nothing committed; this is a middle round of a review → fix → review loop, so it is the targeted run, not the full gate, which the test step runs after the loop's last fix):

- typecheck and `lint:async`: clean. `quality_gates.py` hygiene and wiring on this round's files: 0 leads, 0 unwired new exports (`oppositeSwitchKey`, `folderKeyOf`, `sameServersHome` all have production callers).
- With the machine's `CLAUDE*`/`BASH_*` variables removed: the stack and settings side (`stack-copy`, `stack-keeps-own`, `account-write` and its guards, `settings-edit` and its guards, `settings-files`, `plugins` and its guards, `skills`, `skills-stack-undo`, `rules`, `hooks`, every `harness-mirror*`), 20 files, 1043 pass, 0 fail; the journal side (`server-edit-journal`, its guards, `servers`), 249 pass; `index.test.ts` 22 pass; the webview (`RunPanel.waiting-said`, `RunPanel.slash-send`, `RunPanel.claude-ext`, the three dialog files) 118 pass. After the last test-only edits, `stack-copy`, `server-edit-journal` and its guards again: 245 pass, 0 fail.
- Not run in this round: the whole unit suite, e2e, `test:scripts`, `test:remote-protocol`, Windows, Linux, the real `claude`.
- The ledger: one open row, R5-M1j (the owner's).

### 11.11 Fix round 7 (review 7 of fix round 6, on `efa9ce51`)

The review is `code-review-7.md` (a working file, not in the repository; see the header) (2 should-fix, 3 nits). The rows are under "Round 7" in `findings.md`, written before any edit, with the red output in `red-7/`. Each fix's test was run against the code the review read, or with the fix's line taken out, and went red on its assertion.

**R7-S1, by the rule** (family "server edit journal homes", R4-S16, R6-S4, R7-S1): two accounts that keep their servers in one folder have one set of servers, so a user or local copy is the folder's. `leftoverServerEdits` takes the window's accounts with their folders (`ShownAccount`) and lists a copy for an account that wrote it or keeps its servers in the folder it records, whether or not the account that wrote it still exists (`here` and `anywhere` alike). In `servers.ts`, a copy listed by its folder carries `of`, the window's account in that folder (the stack's first account before a backup), and its row's Remove goes there (`buildRows` `own`). Its row says no start puts it back when its writer still exists and keeps its servers elsewhere now, as `recoverOne` does. Found while fixing: a repository's (`project`) copy written by another account was `own: true`, and its Remove was refused; a repository's copy is no account's own now. `agetor claude mcp rm` without `--scope` reads the same rows, so it finds such a copy too.

**What else changed.**

- R7-S2: `index.test.ts` drives `claudeExtForgetHarness` with `harnesses.list` failing once (the copy stays; a later removal drops it) and with a codex row whose servers folder is the removed account's (the copy goes).
- R7-N3: `dropHarnessServerEdits`' `others` and `RecoverDeps.accounts` are required, so a caller that leaves them out fails the typecheck instead of getting the behavior from before R6-S4. Tests pass `[]` or their world's accounts.
- R7-N1, R7-N2, R7-S1e: the `dropHarnessServerEdits` jsdoc and `claude-extensions.md` say that a copy kept for an account that is removed in turn waits for the next start, secrets included, which drops it once no account keeps its servers there; who lists a leftover and where its Remove goes; and that a plugin switch kept or not given (fates `kept`, `absent`) is named with `mirrored: false` whatever the change is about.
- This round's own guards, generated from every changed condition, filter, default and `catch` of its logic hunks, each red with that guard alone broken (`red-7/`): the folder clause of `ofShown`, its null and no-folder checks, `anywhere`, the folders `servers.ts` passes, the no-folder branch, `of` in `own`, the project clause, `moved` for a copy listed by folder and its failed lookup, both `index.ts` guards of R7-S2. The first-account-first order is not a guard: either account drops the same copy. Two clauses of the no-folder branch were one guard twice and became one.
- No test was deleted. Every caller of `leftoverServerEdits` passes accounts; tests that listed by id pass `home: null` (`byId`).

**Gate after the last edit of round 7** (nothing committed; run with the machine's `CLAUDE*`/`BASH_*` variables removed):

- typecheck and `lint:async`: exit 0. `quality_gates.py` wiring on this round's files: 0 unwired new exports. hygiene: only older lines (presence checks `=== undefined` on a secret, flagged as compares, and a fixture's sleep).
- The whole unit suite the way CI runs it (`bun scripts/test-ci.ts --workers 3 --unit-timeout-ms 240000`, all four shards as one): 23786 pass, 0 fail, 80 skip, 970 files, 2500 s. `test:scripts` 268 pass, `test:remote-protocol` 134 pass.
- Not run: e2e, Windows, Linux, the real `claude`.
- The ledger: one open row, R5-M1j (the owner's).


### 11.12 Test Writer (after review 8)

Review 8 approved fix round 7 with two nits: R8-N1, fixed here, and R8-N2 (two leftovers of one name, scope and `own` share a row key in the window, and `agetor claude mcp rm` answers "stored in user and user"), left open here and fixed in §11.13 (M8). Every guard of rounds 5 to 7 already had a unit test with a red proof; what no test drove was the assembled flow those rounds changed. Added, each shown red with its mechanism broken in a scratch copy (the case ledger names the breaks): I4.9 to I4.11 (design B through the routes, the stack's Save and Restore, a backup's own switch and its running session), J1 to J3 (the shared-folder copy of an interrupted server edit after a real SIGKILL; `fixtures/claude-ext/edit-core.ts` now knows several accounts and has `forget` and `list`), and E2.9 (design B's notice in the window). R8-N1 is fixed in `claude-extensions.md`. `scripts/test-ci.ts` weights: `it-propagate` 32 → 38 s, `server-edit-orphans` 15 → 17 s.

**Found: R8-T1 (open, for Test Loop).** I4.11 fails: a switch-off made on a stack reaches the running session of a backup whose own "on" switch the copy kept (`propagate.ts` `holdsSwitch`: "off goes to every account of the stack", the rule from before design B), and that session stores the opposite switch beside the backup's own. The fix belongs with the rule in `claude-extensions.md` ("Which sessions a change reaches" and the table row "off everywhere").

**Fixed (Test Loop, step 21): R8-T1.** `holdsSwitch` (`propagate.ts`) now applies one rule to both sides: a switch, on or off, reaches another account of the stack only when that account stores it as the change says after the copy; a backup that kept its own opposite switch, or whose `.claude.json` cannot be read, is not told. Its only caller is `accountsOf`; a toggle is the only change whose session action writes the account file, so no other site has the rule. The two "who takes a change" rows for a switch now give both accounts the copied switch-off, and a new unit test is the switch-on test's twin (red against the old line). `claude-extensions.md` "Which sessions a change reaches" and the table row are updated.

**Fixed (Test Loop, step 21): TL-1, older than this branch.** The final e2e run failed twice on harness-stack swaps that had passed the run before: a provider limit said before the run was registered was dropped, and the turn settled as a success. `orchestrator.ts` now holds a limit, an API error or a session death said in that window (`outcomesBeforeRegistration`) and applies it in `registerActiveRun`. Tests: `orchestrator-early-outcome.test.ts`, which makes the read between the launch and the registration slower than the fake's whole turn. Documented in `harness-stacks.md`.

**Fixed (Test Loop, step 21): TL-1a, opened by the TL-1 fix.** A limit in the log of a run an earlier, tmux-based version left would have started the account switch during boot. That attach joins `bootLimitHold` like the others.

**Fixed (Test Loop, step 21): TL-2.** E3.3 failed once in WebKit: a click on the manager's **Close** did nothing. The window was as tall as its content and centred, so the list that arrived during the click moved Close 155 px up, and the first plugin's switch came to where it had been. The window has one height now (`h-[85vh]`). Test: `claude-ext-window.spec.ts`, "the window and its Close button stay where they are…", red before the fix in every run. The layout checker had not seen it because it looks at one state at a time.

**Fixed (Test Loop, step 21): a test too tight for a busy machine.** `claude-probe.test.ts` "a stub that never answers…" gave the probe 300 ms, in which the stub also had to start and write its pid: under load the probe killed it first, as it should, and the pid file was missing. The budget is 1500 ms. The bound of 3 s is kept, and a budget past it still fails the test.

**Gate of step 21, on the final files** (CLAUDE*, BASH_DEFAULT_TIMEOUT_MS and BASH_MAX_TIMEOUT_MS unset): typecheck and lint:async clean; `scripts/test-ci.ts` 23,799 pass, 0 fail, 80 skip, 971 files; test:scripts 231 pass, 37 skipped on this machine, 0 fail; test:remote-protocol 134 pass; e2e (every claude-ext-*, harness-stack-*, run-panel-header and task-card-bounds spec) Chromium 83/83 and WebKit 48/48. A run during critical memory pressure on the Mac timed out across the board and was set aside; it was run again once memory was freed.

Run earlier, by the Test Writer (step 20), before Test Loop fixed R8-T1 and ran the gate above: typecheck and `lint:async` exit 0; `it-propagate` 10 pass, 1 fail (I4.11); `server-edit-orphans` 10 pass; E2.9 pass in Chromium and WebKit, the whole `claude-ext-account` spec 28 of 28 (the agent's run); `scripts/test-ci.test.ts` 13 pass. Not run: the whole unit suite, the other e2e specs, `test:scripts`, `test:remote-protocol`, Windows, Linux (Test Loop).


### 11.13 Fix round 8 (review 9 of the branch at `611de2d8`)

The review is `code-review-9.md` (a working file, not in the repository; see the header) (11 must-fix, 26 should-fix, 10 nits, 3 questions). It read the whole branch, not only the last round. The work was split by file between six agents, each with its own files; a test was run against the code the review read, or with the fix's line broken, and went red, except where this section says otherwise.

**Must-fix.**

- M1: a switch made in a session on a backup account starts the first account's session outside every lock. When the stack's order changed meanwhile, the lock is let go and it tries again, three times at most.
- M2 to M5 (`server-edit-journal.ts`): a put back marks its file as under way until its last note is written; a Remove waits for, or is refused by, a live command filed under an unknown repository; an edit's file stays while one of its own commands may still run; an add that ended unseen and was then put back answers that the outcome is not known.
- M6: a stopped sign-in is guarded from the moment it is stopped, and no sign-in is judged while its server is edited or removed here.
- M7 to M9 (window and CLI): every tab tells a partial change by one rule (`changeToast`, `reportChange`); leftover rows have a key of their own (R8-N2), in the CLI too; a client secret typed for a pasted server belongs to the whole definition.
- M10, M11 (tests): a pid is read from a file that is whole and ended through `endVerified`; the seven mirror test files clean up under one root.

**Should-fix and nits, by area.**

- Security (S1 to S8): the version fallback needs the same environment too; Claude's own approvals count only for a file of the repository or the session's own folder; a copy into a task's folder checks where it stands after each step; one rule for a credential in an address given to git; `.git` in any letter case; launcher options that load code; names and paths written out in the window; a recorded folder is compared as text and never looked up.
- Reliability (S9 to S14): one change of a stack and its copy at a time; one wait per journal file; a preview belongs to its task or account; removing an account ends its sign-ins; of two status reads the one begun last counts; held outcomes of a run that never registers are dropped.
- The stack copy (S15 to S19): only the keys the change is about count; an equal entry with parts of the backup's own is left unrecorded; a backup that joined meanwhile is compared with another member's read; a file that could not be merged is "did not get", not "kept its own"; a switch is claimed only in the direction it was made.
- Servers, plugins, skills, approvals (S20 to S23), the window and the CLI (S24, S25), the tests and these docs (S26), N1 and N3 to N10.

**Refuted.** N2: a helper session that goes stale while it starts has ended before `ready` resolves, and `manager()` already refuses with `ext-no-session`; a test pins it. One part of N5: two imported names cannot collide by case, since names are lowercased and de-duplicated first.

**Done another way than the review proposed.** S25: a job's own poll does not put a list back at once, which would cancel every list slower than 2 s; it waits 10 s, and does it twice at most.

**Without a red test of its own.** N1 (a folder resolved once per pass), the rollback of `inUse` in N5 (the leak cannot be seen from outside), S10 (red only on a counter the old code does not have) and the `clearPick` half of S24 (red together with `pick`). The lock per folder (S20) and the notice to accounts that share one are each tested, but not together.

**Questions of the review.** Q1: accounts that share a configuration folder are supported, as round 7 already treated them; they wait for each other's locks and are told of each other's changes. Q3: the review files stay out of git on purpose; the links to them are plain names now. Q2 is the owner's: R5-M1j, R6-S3, the scope note of design B, E1 to E39, U1 to U4, and whether the live checks L1 to L7 are needed before the merge.

**Merge with `main` after the round.** `main` had a migration 105 of its own (Rovo), so this branch's 105 and 106 are `106_claude_ext.sql` and `107_claude_mcp_approvals_by_definition.sql` now, with the old ids as aliases. The sections above use the numbers they were written with.

**Behavior that changed.** A marketplace address `ssh://<user>@host/…` with a user other than `git` is refused, as a skill import's already was. A local Add is refused when git cannot name the repository.

**Gate of round 8** (run with the machine's `CLAUDE*`/`BASH_*` variables removed):

- typecheck and `lint:async`: exit 0. `test:scripts` 231 pass, 37 skipped on this machine, 0 fail; `test:remote-protocol` 134 pass.
- The whole unit suite (`scripts/test-ci.ts --workers 5`) found three files that needed a change, each run again and green: `discovery-fs.test.ts` (one more bounded read, for the real path of the home folder), the token scan of `usage-sources.test.ts` (a parameter name in three fixtures), and I2.19 of `it-launch.test.ts`, which pinned the callback being handed on after the definition had changed (S20). The run had not ended when this was written; its result and that of e2e are in the pull request.
- Not run: Windows, Linux, the real `claude`.
