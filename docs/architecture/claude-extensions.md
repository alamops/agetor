# Claude extensions manager

Claude Code lets a person manage its MCP servers, claude.ai connectors, plugins, marketplaces, skills, permission rules, hooks and sign-in from the terminal. Claude runs under Agetor through the Agent SDK, where those screens do not exist. The extensions manager is Agetor's own version of them: a window in the app (**Manage extensions**) and the `agetor claude` commands, both over the `/claude-ext` routes. It is for `claude-code` tasks and accounts only.

Agetor changes Claude's configuration only when the user asks for it here. Where Claude has a command or an SDK request for a change, Claude makes it; Agetor writes a file itself only where Claude has neither (see [Settings files](#settings-files)).

Two parts of it run without the window ever being opened, because they decide what starts: the [launch hold](#the-launch-hold), which keeps a repository's MCP servers off until the user approved them, and the [duplicate connector check](#duplicate-connectors).

Code: [`src/bun/claude-ext/`](../../src/bun/claude-ext/) (put together in `index.ts`), the host side in [`host/claude-ext-ops.ts`](../../src/bun/host/claude-ext-ops.ts) and [`host/claude-ext-session.ts`](../../src/bun/host/claude-ext-session.ts), the types, error codes and redaction both processes share in [`src/shared/claude-ext.ts`](../../src/shared/claude-ext.ts), the CLI in [`src/cli/commands/claude-ext.ts`](../../src/cli/commands/claude-ext.ts), the window in [`components/claude-ext/`](../../src/mainview/components/claude-ext/) with its state in [`lib/claude-ext-store.ts`](../../src/mainview/lib/claude-ext-store.ts) and its wording in [`lib/claude-ext-view.ts`](../../src/mainview/lib/claude-ext-view.ts).

| Module of `src/bun/claude-ext/` | Owns |
|---|---|
| `index.ts` | builds everything on the first call and hands out the functions the rest of the core uses |
| `context.ts`, `session.ts` | which account, folder and process answer for a task or an account |
| `launch-hold.ts`, `approvals.ts`, `census.ts` | what a Claude process may start |
| `config-read.ts` | reading Claude's files (it never decides, writes or logs) |
| `claude-cli.ts` | the only place that runs `claude mcp …` and `claude plugin …` |
| `settings-edit.ts`, `settings-files.ts` | the only edits of Claude's settings files made here, with backups and undo |
| `account-write.ts` | which account of a stack is written, and the copy to the others |
| `propagate.ts`, `notices.ts` | carrying a change to sessions that already run, and what the app says about a task |
| `servers.ts`, `plugins.ts`, `skills.ts`, `rules.ts`, `hooks.ts`, `account.ts` | one tab each |
| `routes.ts` | the HTTP side: scope, account gate, jobs, redaction, error codes |

## Who answers

Every request has a **scope**: a task or an account (a harness), never both.

1. **The task's live session.** When the task's [agent host](agent-host.md) has a Claude session, the question goes to that process as a [`request` command](agent-host.md#protocol). It is the only process that can say what the conversation has loaded.
2. **A helper session.** With no live session, Agetor starts a short-lived one: the `agent-host ext-session` child ([agent-host.md](agent-host.md#the-ext-session-child)). It sends no prompt, runs no hook and leaves no saved session. For a task it starts in the task's folder, but only when that folder is prepared, exists and the user has trusted the repository (`isClaudeTrusted`, `claude-trust.ts`). Otherwise, and always for an account, it starts in a neutral empty folder (`<dataDir>/discovery/probe-cwd`), which belongs to no repository.

A helper session serves one account and folder. It is closed after 2 minutes without a request, kept up to 10 minutes while a sign-in is open, and replaced when the configuration it read has changed. Account sign-in always uses a helper of that account in the neutral folder, also when the window was opened from a task.

A read is tried a second time when its process ended under it. A change is never sent twice: when its answer is lost, the caller gets `ext-not-confirmed`, or `ext-no-session` when the helper session ended, and reads the state again: the change may have been made in both cases. Reads wait 15 s, slow changes 45 s, and waiting for a sign-in to finish 10 minutes.

**Lists do not come from one place.** A session's status cannot name a server that is held or a connector that is hidden, and it leaves the `env` of a program out. So the lists join what the session reports with what the files say. A stored entry, not the running one, is what an edit begins from.

## The launch hold

A `.mcp.json` in a repository can start any program. In the terminal Claude asks first; an SDK session does not. `claudeExtLaunchHold` therefore runs before every Claude process Agetor starts for a task or for the manager (a task's host, a helper session, the connector check) and decides what it may start:

- It reads the `.mcp.json` of the real working folder and of every parent up to the root, as Claude does, up to 1 MB each.
- Every server name with an entry the user has not approved goes into the SDK setting `disabledMcpjsonServers`, which keeps it from starting.
- When nothing sure can be said, the process starts with `--strict-mcp-config`, so no MCP server starts but the ones Agetor passes itself (a pipeline step's own). That is the case when a file cannot be read, when the installed `claude` is unknown or older than 2.1.348 and there is something to hold (older versions ignore the setting), when a server's name cannot be held, or after any error. The hold never blocks a launch and never throws.
- Hidden connectors go into `deniedMcpServers`.

The child that reads the usage meter needs no hold: it always starts with no MCP server.

The files are read again when anything waited for longer than 100 ms, and the launcher asks for the result after its own last wait ([agent-host.md](agent-host.md#starting-a-host)), so a server added to a file in between cannot slip through.

`capabilities` reports why a session is strict, and the window and the run panel say so.

**Kill switch.** `AGETOR_CLAUDE_EXT_HOLD` = `0`, `false`, `off` or `no` turns the hold off: nothing is held, hidden or strict, a repository's servers start without an approval, and that is logged once. Both the window and `agetor claude status` show that it is off.

## Approvals of a repository's servers

An approval binds a **file**, a **server name** and a **fingerprint** (SHA-256 over the whole entry in a canonical form). It is stored in `claude_mcp_approvals` ([persistence.md](persistence.md#claude-extensions-migration-105)). An entry that changed in any way needs a new approval.

- **The file's key.** A folder inside a repository is named after the main checkout, so one answer holds in every task's worktree of it. A folder outside a repository goes by its real path. In a submodule, or where `.git` points elsewhere, the folder's own path is the key. When git cannot say which, nothing is decided and the server stays pending.
- **Claude's own answers.** Where Agetor has no row, it looks at what the user answered in a terminal: the account's `.claude.json` and `settings.json`, and the main checkout's `.claude/settings.local.json` when git does not track it and no link leads to it. A rejection anywhere wins. An approval is taken over once and stored with the fingerprint of that moment (`source: terminal`). Never from the repository's own `.claude/settings.json`, which a clone can bring. In a submodule Claude's approvals are not taken over, its rejections are.
- **`enableAllProjectMcpServers` in the user's own settings is not followed.** It approves servers nobody has looked at, so each is asked about once.
- **During a session.** An approval connects the server in the running session when that is safe: its entry is valid, exactly one file defines the name, and it holds no `${VAR}` (Claude fills those in only when it reads the file itself). Otherwise the next session loads it. An approved server never replaces a running server of the same name that the user, the organization or a pipeline defined.
- **During a turn** nothing is changed. The answer is kept in the preference `claudeExt:asks` and carried out when the turn ends, also when the core restarted meanwhile.
- **Before every reload** and before anything is started by name, the whole hold is sent to the session again, so a reload never starts an unapproved entry.

This protects against a repository starting programs by itself. It does not protect against an agent, which can already run commands as the user ([security.md](security.md#claude-extensions)).

## Duplicate connectors

A plugin can bring an MCP server whose address is also that of one of the account's claude.ai connectors. In a terminal Claude keeps the plugin's server. An SDK session keeps the connector and drops the plugin's server, so a plugin that works in the terminal would be missing its tools here. Agetor finds such connectors and hides them, and the plugin's server loads again.

The check (`census.ts`) starts a helper session with nothing hidden, waits at most 3 s for its servers to settle and looks for enabled plugin servers the session does not have, each with the connector at its address. The result is the server-managed preference `claudeExt:census:<harnessId>`. A check runs before an account's first launch (which waits at most 8 s for it), 2 s after a plugin, a connector or the sign-in changed, when the server list is read and the result is older than a day, and on **Check again**. With no plugin server on the account nothing is started. A live session's status adds what it shows, which covers a plugin enabled for one repository only and one installed from a terminal; the app then offers a restart.

A connector is hidden only in a session whose folder loads the plugin it duplicates, and only while that plugin's server still has the same address; otherwise the session would have neither. A plugin server that is missing while no connector has its address is listed as "Choose a connector to hide", and the user's pick is kept. If Claude stops dropping these servers, nothing is hidden any more.

## Changes

A change for a repository (`local` or `project`) needs a task whose folder is prepared and trusted. A multi-repository task offers "All my projects" only, because its working folder is no repository.

### Servers and connectors

`claude mcp add-json` stores a definition, read from stdin. An edit removes the old entry and adds the new one, because Claude refuses a name that exists; when the second step fails the old entry is put back. A masked value (`•••`) in an edited definition means "keep what is stored" and is filled in from the stored entry; a mask with nothing behind it is refused. Definitions can be stored for the user (all projects), for this project only (`local`) or in the repository's `.mcp.json` (`project`).

Claude files the on/off switch of a server under the task's repository, so switching needs a task. A connector is added with `claude mcp add --web`; a failure carries the link to the connectors page on claude.ai.

An MCP sign-in shows a link. Claude's own callback finishes it and tells nobody, so Agetor looks at the server every 3 s for 10 minutes. A browser on another machine cannot reach that callback: the user pastes the address it ended on. Both keep the session from being released until it is done, and the account's other sessions are told afterwards. Signing out removes Claude's sign-in for that server.

The pipeline's own server cannot be switched off, reconnected, signed in or out, edited or removed here. It can be switched back on.

### Plugins and marketplaces

Everything goes through `claude plugin …`. When installing or downloading a plugin means running a command its marketplace names, nothing runs: the request fails with `ext-confirm-command`, the command and its hash. The caller shows the command and repeats the request with that hash, and a command that has changed since is refused again. Secret plugin options live in each account's own store, so they are saved on every account of a stack, and the answer names the accounts where that failed. A marketplace address that carries a credential is refused. A built-in plugin (`…@builtin`) can only be switched and configured.

### Skills

A skill is on, off, shown to the user only, or listed by name only; that is `skillOverrides` in a settings file. A new skill is written to the account's `skills/` folder or the repository's `.claude/skills/`.

An import is shown before it is made. The preview copies the files into `<dataDir>/claude-ext-imports/` and lists them with a hash of each; the import writes exactly those bytes or fails with `ext-changed`. Previews are kept 10 minutes, four at most, and what a core that ended left there is removed at the next preview. Limits: 1,000 files and 32 MB, no symbolic link, and an existing skill is never replaced. A Git address is `https` or SSH, with no user name, password or query in it. The clone takes the newest commit only, with no hooks, templates, submodules or prompts, and is stopped after 120 s.

### Permission rules, folders and hooks

Claude has no command for these, so `settings-edit.ts` writes them. The lists come from the files; a live session adds the rows only it knows (managed settings, plugins). An allow rule with a `*` in its server name is refused. The bare forms Claude accepts for MCP tools (`mcp__my-server__get`, `mcp__github__*`) are valid rules.

### Account

Claude's own sign-in, started by the user: a link, then either Claude's callback or a code typed in. It shows which account is signed in. Neither the address nor the code is logged. When the sign-in on disk differs from what a helper answers (someone ran `/login` or `/logout` in a terminal), the account's helpers are replaced once. A running session keeps the sign-in it started with, so the app offers to restart it.

## Settings files

`settings-edit.ts` makes typed edits only: add or remove a rule or a folder, set a skill's state, add, change or remove a hook. It never takes a file's new content from a caller.

| Scope | File |
|---|---|
| `user` | the account's `settings.json` |
| `local` | the main checkout's `.claude/settings.local.json`, which Claude applies in every worktree (the worktree's own in a bare repository) |
| `local-worktree` | the worktree's own `.claude/settings.local.json`; entries there can be listed, changed and removed, not added |
| `project` | `.claude/settings.json` in the task's folder |

- **Refused, never repaired:** a file that is not strict JSON, or that could not be written back without changing something nobody edited (`ext-settings-unparsable`), a file reached through a symbolic link (`ext-settings-symlink`), and one over 1 MB.
- **No lost edit.** The file is read again right before the write. If it changed, the edit is made once more on the new text, then given up (`ext-settings-conflict`). Writers of one file inside Agetor take turns (`withSettingsPathLock`, keyed by the real path); `hook-installer.ts` takes the same lock for Agetor's own hook entries.
- **Backups and undo.** The text before each edit is saved under `<dataDir>/claude-ext-backups/<hash of the path>/` (folder 0700, file 0600, the newest 20 per file). Undo puts it back only while the file still holds what the edit wrote.
- **Kept out of git.** When an edit creates a `.claude/settings.local.json` that git would show, `**/.claude/settings.local.json` is added to the repository's `info/exclude`. An undo leaves that line.

## Accounts in a stack

A change is made on the stack's **first** account and then copied to the others by the mirror ([harness-stacks.md](harness-stacks.md#mirror-config-only-never-login)), so the next copy cannot undo it. The exceptions:

- **Safe mirror mode** does not copy permission rules and hooks, so those are written to the first account like everything else, stay there, and the answer says `mirrored: false`. The on/off switches of skills and servers are copied in both modes.
- **Switching a server** in a session that runs on a backup account is done by Claude on that account. Agetor then makes the same switch on the first account and marks the backup's as the mirror's own (`claimServerSwitch`).
- **Connectors and the sign-in** belong to one claude.ai account, so they are never copied.

`withAccountConfigLock` (`harness-mirror.ts`) keeps an edit and a mirror of the same account apart.

## Sessions that already run

Claude reads its configuration when it starts. `propagate.ts` marks each running session a change concerns and lets it catch up when no turn is open: at once for an idle session, else at the end of its turn. A core that restarted knows nothing of what its sessions missed, so it marks each of them once.

| Change | What a session does |
|---|---|
| server, plugin, marketplace | hold sent again, configuration reloaded, edited servers reconnected, approvals compared |
| skill | skills reloaded |
| MCP sign-in | the server reconnected, in sessions of the same account |
| server switched | switched, in sessions of the same account and repository |
| approval | approved servers connected |
| rule, folder, hook, skill switch | nothing: Claude reads its settings files itself within about 3 s |

A reload can change the tools a cached conversation was built with, which makes the next message cost more. Such a reload is never made on its own. It waits, and the user picks **Apply now** or **From the next session**. A server left to the next session is remembered by its name and definition, so another one that waits later, or the same one edited again, is still shown. A reload that fails is tried three times, then waits for the user as well. A skill reload, a switch or a reconnect after a sign-in is given up after three lost answers, or at once when Claude refuses it. Waiting for a busy session is not a try.

**Restart session** ends the task's Claude process; the next message starts a new one that resumes the conversation. It is refused (`ext-busy`) while a turn is open or starting, a card waits, background work runs, the host's state is unknown or the task is being moved to another account. A message sent during the restart waits for the new process.

## What the app says about a task

`GET /claude-ext/overview` is kept by `notices.ts` and never starts a process: servers that wait for an approval, servers that stopped working or need a sign-in, requests of a server that wait for an answer, changes that wait, a useful restart and why, why a session started without MCP servers, the organization's policy notes, and the state of the stack's copies. A server counts as "needs attention" only when it has connected on this account before (`claude_ext_seen_servers`), so one that was never set up stays quiet.

A change sends `claude_ext_changed` to the app over the global event stream. It is state, not history: no `run_events` row is written.

**A request of an MCP server between turns** (a form or a link, "elicitation") has no run to show a card in. The driver keeps it, and the run panel and `agetor claude asks` / `answer` show it. During a turn it is the [usual card](harness-claude-code.md). A form's choices come from `enum` with `enumNames`, or from `oneOf` / `anyOf` entries that each have a `const` and a `title`; what is sent back is the server's value, not the label.

## Routes

All are under `/claude-ext`, `app+cli`, and closed to a paired phone (no `remote` policy). The scope is exactly one of `?task=<id>` or `?harness=<id>`; only `jobs/:id` takes none.

| Path | Methods |
|---|---|
| `overview`, `asks/:id/answer`, `session/apply`, `session/restart` (a task only) | `GET`; `POST` |
| `servers`, `servers/:name` | `GET`, `POST`; `PUT`, `DELETE` |
| `servers/:name/` `toggle` (a task only), `reconnect`, `sign-in`, `sign-in/callback`, `sign-in/cancel`, `sign-out` | `POST` |
| `connectors`, `census` | `POST`; `GET`, `POST`, `PUT` |
| `project-servers/:name/approve`, `…/reject` (a task only) | `POST` |
| `plugins`, `plugins/:id`, `plugins/:id/options` | `GET`; `GET`; `GET`, `PUT` |
| `plugins/install`, `plugins/:id/` `update`, `enable`, `disable`, `uninstall` | `POST` |
| `marketplaces`, `marketplaces/:name`, `marketplaces/:name/update` | `POST`; `DELETE`; `POST` |
| `skills`, `skills/reload`, `skills/:name/state`, `skills/import/preview`, `skills/import` | `GET`, `POST`; `POST`; `PUT`; `POST`; `POST` |
| `rules`, `rules/remove`, `folders`, `folders/remove` | `GET`, `POST`; `POST`; `POST`; `POST` |
| `hooks`, `hooks/update`, `hooks/remove`, `settings/undo` | `GET`, `POST`; `POST`; `POST`; `POST` |
| `account`, `account/sign-in`, `account/sign-in/code`, `reload` | `GET`; `POST`; `POST`; `POST` |
| `jobs/:id` | `GET` |

- **Long work.** A change marked `long` in `routes.ts` (one that runs a `claude` command, or applies something to a session) answers `202 {pending: true, jobId}` after 1.5 s and goes on. Reads, the start of a sign-in and edits of a settings file or a skill hold the request open instead. `GET /claude-ext/jobs/:id` gives the result, kept 10 minutes; a finished job also sends `claude_ext_changed`.
- **Account gate.** Every change passes the same check as an edit of the account's harness, for every account of the stack, and an undo also for the account whose file the backup belongs to ([security.md](security.md#claude-extensions)).
- **`session/apply` with no live session** answers `200` with nothing waiting and a `note`: the next session reads everything anyway.
- **Answers are redacted** a second time in `routes.ts`. The one exception is the entry of a server that waits for approval: it is shown as the repository wrote it, because the user approves what they can see.

Errors carry a `code` (`EXT_ERROR_STATUS` in `src/shared/claude-ext.ts`): `invalid` 400; `not-found` 404; `ext-no-session` 503; `ext-not-confirmed` 504; `ext-claude-failed` 502, with a `link` where one helps; and 409 for `ext-unsupported`, `ext-cli-too-old`, `ext-signin-unsupported`, `ext-busy`, `ext-held`, `ext-not-trusted`, `ext-server-off`, `ext-changed`, `ext-confirm-command`, `ext-settings-unparsable`, `ext-settings-conflict` and `ext-settings-symlink`. The database worker's own failures are 503 as on every route; any other failure is a plain 500, and only the error's name is logged.

## Command line

`agetor claude <command>` with `--task <id>` or `--harness <id>`:

```
mcp          ls | add --line - | add-json <name> - | edit <name> - | rm | on | off | reconnect
             login [--callback <url|->|--cancel|--no-wait] | logout | approve | reject | connector-add | census
plugin       ls | install | update | enable | disable | uninstall | options [-] | details
marketplace  ls | add | rm | update
skills       ls | reload | set <name> <on|off|user-invocable-only|name-only> | create | import
permissions  ls | add | rm | add-dir | rm-dir
hooks        ls | add - | edit <id> - | rm
status | login [--code -|--no-wait] | reload | apply [--next-session] | restart | undo <backup-id>
asks | answer <id> (--accept [-]|--decline|--cancel)
```

`src/cli/usage.ts` has every flag. Secrets are read from stdin only: a header or an environment value given as an argument is refused, because every program on the computer can read another's arguments. A change is confirmed unless `--yes` is given, and refused when there is neither a terminal nor `--yes`. `--yes` accepts at most three commands a plugin asks to have confirmed. Text that comes from a server, a plugin or a repository is printed through `src/shared/terminal-text.ts`.

## The window

`ClaudeExtDialog` is rendered once, in `App.tsx`, above Settings and below confirmations, with the tabs Servers, Plugins, Skills, Permissions, Hooks and Account. A click on the backdrop does not close it. Ways in: the [run panel](run-panel.md#claude-extensions) (a button, a notice, slash commands, old transcripts), the [composer](prompt-composer.md#the-way-into-the-extensions-manager) and an account's row in Settings → Harnesses.

- **One copy of the state.** `lib/claude-ext-store.ts` holds it for every surface. Reads and actions go in two lanes, one request at a time in each, so the manager never uses more than two of the webview's connections. It polls every 5 s while a list is open and opens no event stream of its own: `App.tsx` forwards `claude_ext_changed` to `publishClaudeExtChanged`.
- **Text fields** are the three wrappers in `fields.tsx` (`ExtTextField`, `ExtCodeField`, `ExtSecretField`), which have no microphone; a test fails on any other text field in this folder ([dictation.md](dictation.md)).
- **Focus stays inside.** Rows vanish under the user's hands (a server is removed, a notice is settled), so `focus-home.ts` names where the focus goes then, and a control that cannot be used now is `blocked`, not `disabled`, which would drop the focus.

## Deleting, archiving, removing

- **Delete and archive** of a task first close its helper session and let no new one start until the teardown is over. `claude` commands that run in its worktree get 10 s to finish (the three commands of an edit count as one), then they are ended; putting an entry back gets 10 s more ([task-lifecycle.md](task-lifecycle.md)). A pipeline's step or helper leaves its parent's folder alone.
- **An account that is switched off** has its helper sessions closed. The manager can still be opened for it.
- **An account that is removed** also loses its connector check and its "has connected before" rows. Approvals stay: they belong to the user, not to an account.
- **Quitting** needs no step: a helper session ends when the core's end of its stdin closes, however the core ended.

## Tests

Unit tests sit beside each module. The `it-*.test.ts` files of `src/bun/claude-ext/` run real hosts and helper sessions against the Claude stub, and the browser tests are `e2e/claude-ext-*.spec.ts`. The stub's plugins, servers, rules and sign-ins, and the `backend.claude` helpers are in [testing-seams.md](testing-seams.md#the-claude-extensions-manager). No test runs the real `claude` or reads a real account folder.

## Known limits

- Nothing was tried against a real Anthropic account, real claude.ai connectors or a real MCP sign-in in a browser. The behavior of `claude` and the SDK it rests on was measured with synthetic servers and plugins (`scripts/claude-ext-facts.ts`).
- The duplicate check compares the address a connector reports with the plugin's. That the two are equal for real connectors is assumed, not measured. When they are not, the server is listed as "Choose a connector to hide".
- What happens when a parent of the working folder is one macOS protects (Documents, for example) was not measured. A `.mcp.json` that cannot be read there makes the session start without MCP servers.
- A user who set `enableAllProjectMcpServers` is asked about each server once all the same.
- The Windows paths have not been run on Windows.
- `/reload-plugins` sent as a message from the CLI or a phone goes to Claude as text and is not guarded by the hold.
- An error of a **plugin's** server can repeat a plugin option, the value behind a `${VAR}` or a value of an older definition: Agetor does not hold those, so it cannot take them out.
