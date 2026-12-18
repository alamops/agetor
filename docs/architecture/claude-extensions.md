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
| `server-edit-journal.ts` | the old entry of a server while an edit replaces it, and putting it back at the next start |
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
- When nothing sure can be said, the process starts with `--strict-mcp-config`, so no MCP server starts but the ones Agetor passes itself (a pipeline step's own). That is the case when a file cannot be read, when there is something to hold and the `claude` about to run is older than 2.1.348 (older versions ignore the setting; reason `claude-too-old`) or its version does not come in time or cannot be read (reason `error`, a check that could not be made: the version is asked of that binary each time, never taken from a cache), when a server's name cannot be held, or after any error. The hold never blocks a launch and never throws.
- Hidden connectors go into `deniedMcpServers`.

The child that reads the usage meter needs no hold: it always starts with no MCP server.

The files are read again when anything waited for longer than 100 ms, and the launcher asks for the result after its own last wait ([agent-host.md](agent-host.md#starting-a-host)), so a server added to a file in between cannot slip through.

`capabilities` reports why a session is strict, and the window and the run panel say so (`strictReasonOf`, the one place that words it). A session the account's own arguments start with `--strict-mcp-config` gets no such reason: Agetor did nothing there, a restart would start it the same way, and so no restart is offered for it and an approved server says it does not load in this account's sessions (`not-in-session`).

**Kill switch.** `AGETOR_CLAUDE_EXT_HOLD` = `0`, `false`, `off` or `no` turns the hold off: nothing is held, hidden or strict, a repository's servers start without an approval, and that is logged once. Both the window and `agetor claude status` show that it is off.

## Approvals of a repository's servers

An answer is about one definition: it binds a **file**, a **server name** and a **fingerprint** (SHA-256 over the whole entry in a canonical form). `claude_mcp_approvals` keeps one row per file, name and fingerprint ([persistence.md](persistence.md#claude-extensions-migrations-105-and-106)), so an answer replaces only an answer about the same definition. Two worktrees of one repository share the file's key: rejecting a new definition in one leaves the approval of the old one, which the other may still run. An entry that changed in any way needs a new approval.

- **The file's key.** A folder inside a repository is named after the main checkout, so one answer holds in every task's worktree of it. A folder outside a repository goes by its real path. In a submodule, or where `.git` points elsewhere, the folder's own path is the key. A folder whose `.git` git refuses at once, twice in a row (a broken `.git`), goes by `folder:` and its real path, a key no repository can have. When git cannot say which, nothing is decided and the server stays pending.
- **Claude's own answers.** Only where Agetor has no answer at all for the file and name, whatever definition, does it look at what the user answered in a terminal: the account's `.claude.json` and `settings.json`, and the main checkout's `.claude/settings.local.json` when git does not track it and no link leads to it. A rejection anywhere wins. An approval is taken over once and stored with the fingerprint of that moment (`source: terminal`). Never from the repository's own `.claude/settings.json`, which a clone can bring. In a submodule, and in a folder keyed by `folder:`, Claude's approvals are not taken over, its rejections are.
- **`enableAllProjectMcpServers` in the user's own settings is not followed.** It approves servers nobody has looked at, so each is asked about once.
- **During a session.** An approval connects the server in the running session when that is safe: its entry is valid, exactly one file defines the name, and it holds no `${VAR}` (Claude fills those in only when it reads the file itself). Otherwise the next session loads it. An approved server never replaces a running server of the same name that the user, the organization or a pipeline defined.
- **An answer touches its own server.** Approving or rejecting one server in a session leaves the others approved meanwhile waiting for **Apply now**. A rejection removes the copy the session it was given in connected live, whichever definition that copy runs. In any other session a live copy goes only when the definition it runs was rejected or its name left the files: one that runs a definition approved before the file changed, or in another worktree, stays.
- **During a turn** nothing is changed. The answer, an approval or a rejection, is kept in the preference `claudeExt:asks` and carried out when the turn ends, also when the core restarted meanwhile.
- **Before every reload** and before anything is started by name, the whole hold is sent to the session again, so a reload never starts an unapproved entry.

This protects against a repository starting programs by itself. It does not protect against an agent, which can already run commands as the user ([security.md](security.md#claude-extensions)).

## Duplicate connectors

A plugin can bring an MCP server whose address is also that of one of the account's claude.ai connectors. In a terminal Claude keeps the plugin's server. An SDK session keeps the connector and drops the plugin's server, so a plugin that works in the terminal would be missing its tools here. Agetor finds such connectors and hides them, and the plugin's server loads again.

The check (`census.ts`) starts a helper session with nothing hidden, waits at most 3 s for its servers to settle and looks for enabled plugin servers the session does not have, each with the connector at its address. The result is the server-managed preference `claudeExt:census:<harnessId>`. A check runs before an account's first launch (which waits at most 8 s for it), 2 s after a plugin, a connector or the sign-in changed, when the server list is read and the result is older than a day, and on **Check again**. With no plugin server on the account nothing is started. A live session's status adds what it shows, which covers a plugin enabled for one repository only and one installed from a terminal; the app then offers a restart.

A connector is hidden only in a session whose folder loads the plugin it duplicates, and only while that plugin's server still has the same address; otherwise the session would have neither. A plugin server that is missing while no connector has its address is listed as "Choose a connector to hide". The user's pick is kept until it is changed or cleared: the picked connector's row offers **Hide that one instead** among the other connectors, which moves the pick of every plugin server it was picked for (`ServerRow.pickedFor`; a move that stops part way says so), and **Show it again**, which takes the pick back (`PUT /claude-ext/census` with `connector: null`; `agetor claude mcp census --clear --for <server>`). A running connector that was picked says so, and carries the plugin servers it was picked for (`ServerRow.pickedFor`): **Show it again** clears the pick for each of them without reading the check. A pick stays while its server is dropped, also when its connector is not listed. A check nobody asked for that finds something else tells the windows that show it. If Claude stops dropping these servers, nothing is hidden any more.

## Changes

A change for a repository (`local` or `project`) needs a task whose folder is prepared and trusted. A multi-repository task offers "All my projects" only, because its working folder is no repository.

### Servers and connectors

`claude mcp add-json` stores a definition, read from stdin. An edit removes the old entry and adds the new one, because Claude refuses a name that exists; when the second step fails the old entry is put back. Definitions can be stored for the user (all projects), for this project only (`local`) or in the repository's `.mcp.json` (`project`).

**What an edit stores is what was sent** (`mergeMaskedDefinition`, `src/shared/claude-ext.ts`). A key, header, variable or argument left out is removed. Only a mask (`•••`) keeps a stored value, at its own place: a header, a variable, a query value, a path token, the address's user name and password (shown as `•••@`), an argument found by its own text and the flag before it. A mask with nothing stored behind it is refused. A mask in the path of an address is matched to the stored token at its place counted from the start or from the end; when those two are different tokens the edit is refused, and the user keeps the masks where they were or types the values. A kept secret that would go somewhere else (another address, scheme, host or port; another program, including another package, script, module or image under the same launcher: npx, `npm exec`/`x`/`run`, `pnpm dlx`/`exec`/`run`, `yarn dlx`/`exec`/`run`, bunx, pnpx, `uv run`, `uv tool run`, uvx, pipx, node, python, bun, deno, docker, `mcp run`, `fastmcp run`, a shell's `-c` line, `cmd /c`, and `env` after its own `NAME=value` words and options; a folder option (`uv --directory`/`--project`, `npm --prefix`, `pnpm --dir`, `yarn --cwd`, `bun --cwd`, `env -C`) is part of the program, and a docker option Agetor does not know counts with the word after it, so an unsure reading asks for one more press; another version of the same package or image (`files-mcp@2`, `pkg==1.5`, `img:2`, a digest) is the same program, while a package taken from a git source, an address or an npm alias is not; or a new address anywhere else in the definition, including a host after a flag or variable whose name holds server, proxy, registry, api, remote, upstream or gateway, and an IP address or a host and port anywhere) is named before saving (`keptSecretsForNewAddress`, `keptHookSecretsForNewAddress`): the form shows it and asks for a second press, and the CLI prints it and asks, and prints it even with `--yes`. When the server still goes where it went and only another value names a new address, the note names no host or program and says the stored value "will be kept while this server's settings name a new address" (`sameEndpoint`: an entry with no `type` is the kind its keys say, `http` with a `url` and no `command`, else `stdio`, and the program under a launcher must be the same too). When the same launcher (`npx`, `uvx`, `node`, `python`, `docker` and the like) starts another package or script, the note does not name the launcher as if it were the program: the form says the value "will be passed to “npx”, which now starts another program", and the CLI names the launcher with its package or script ("given to npx @b/x") when that is one plain word, read from the masked definition, and otherwise says the launcher "now starts another program": a value typed in a shell line or in inline code is never printed.

**An edit that stops halfway is put back.** Before an edit removes an entry, the whole old entry is written to `<dataDir>/claude-ext-server-edits/<uuid>.json` (`server-edit-journal.ts`; file 0600 in a 0700 folder, with the writer's pid and start time). The file goes once the new or the old entry is stored. At the next start of a core (`claudeExtRecoverAtBoot` in `index.ts` and `headless.ts`, which the boot gate does not wait for), each file whose name is still missing is put back with `claude mcp add-json`, under the account's lock (`recoverServerEdits`); a file whose writer still runs is left to it, and one whose account is gone, or whose folder is missing while its parent is there, is dropped (a folder whose parent is missing too, as on a volume that is not mounted, keeps its file). Of several files of one server only the newest counts: an edit that starts drops the older ones, and a start puts back only the newest and drops the rest once it is settled. A file that a Remove or an edit dropped while the start had it in hand is not put back: the start checks, under the account's lock, that the file is still the one it read. Two edits in the same millisecond are ordered by when their file was written. A remove of the name drops its files however it ends, as an edit that ended as it should does; removing an account drops its files (`claudeExtForgetHarness`). A server put back tells that account's sessions and windows (`notices.changed`); a sign-in or client secret it had must be given again. A launch, a helper session of the manager or the duplicate check included, waits at most 10 s for this recovery (`recoveryWaitMs`), then starts with no MCP server (reason `error`); the recovery goes on, and once it has ended nothing waits. The list reads only each file's envelope, again only when the file changed. An old entry over 3 MB is too big to keep, and the edit is refused before anything is removed. While a file is left over, the server's row says so and names it. When the name is missing, the row offers **Remove** (`agetor claude mcp rm <name>` finds it without `--scope`), which drops the file, so the entry is not put back.

**An outcome nobody saw is not a failure.** A `claude` command stopped at its time limit, cut off because its task's folder closed, or whose answer was longer than Agetor reads, may have made its change. The answer says "The change may have been made: check before you try again", never that nothing changed, and the change is followed up as one that was made (the stack's copy, the sessions, the duplicate check). The window names what may or may not have been changed. A command that only reads and gets no answer says "Nothing was changed; try again" (`unanswered` in `plugins.ts`). Saving a plugin's options is a change: one whose end nobody saw is followed up like any other. On a stack, the secret values of such a save are not given to the other accounts; the error names those accounts and says to save again (or to clear again, for values that were cleared).

Claude files the on/off switch of a server under the task's repository, so switching needs a task. A connector is added with `claude mcp add --web`; a failure carries the link to the connectors page on claude.ai.

An MCP sign-in shows a link, with the host it opens beside it. Only an `http` or `https` address with no user name or password is opened or copied (`webLinkAddress`, `src/shared/tmux-choice-class.ts`); for any other the reason is shown instead. **Cancel** works while the address is still being asked for. Claude's own callback finishes the sign-in and tells nobody, so Agetor looks at the server every 3 s for 10 minutes; a server that failed ends the wait with **Start again**. A browser on another machine cannot reach that callback: the user pastes the address it ended on. Both keep the session from being released until it is done, and the account's other sessions are told afterwards. Signing out removes Claude's sign-in for that server.

**A sign-in is judged at every look.** Which definition Claude's callback starts, the one the sign-in was opened for or the one the files give by then, is not measured. So when the definition changes during the sign-in (a project server's entry no longer approved, a stored entry edited), the sign-in is stopped and a server that runs is switched off. Until the sign-in would have expired, Claude may still finish it: the server is looked at again and switched off only while what would run is still nothing the user accepted (a definition not approved, or no entry stored). Approving, editing, switching on or reconnecting the server ends that watch.

The pipeline's own server cannot be switched off, reconnected, signed in or out, edited or removed here. It can be switched back on.

### Plugins and marketplaces

Everything goes through `claude plugin …`. When installing or downloading a plugin means running a command its marketplace names, nothing runs: the request fails with `ext-confirm-command`, the command and its hash. The caller shows the command and repeats the request with that hash, and a command that has changed since is refused again. The window keeps one such question per plugin and scope. Secret plugin options live in each account's own store, so they are saved on every account of a stack, and the answer names the accounts where that failed. A saved option can be cleared (`clear` in the request, `agetor claude plugin options <id> --clear <key>`): it is sent to Claude as an empty value, and clearing a required one adds a note that the plugin needs it. A marketplace address that carries a credential is refused. A built-in plugin (`…@builtin`) can only be switched and configured.

- **Removing a marketplace** uninstalls every plugin installed from it, here and for other repositories, with their saved options, secrets and data. The window and `agetor claude marketplace rm` name those plugins (the list's `elsewhere` holds the ones installed for another repository only, with their folder) and ask first; the CLI asks unless `--yes` is given, and says so when the list could not be read. What Claude says it also did is passed on as its `note`.
- **Installed for another repository only.** Such a plugin is not in the installed list, since nothing done to it from here would work, but it can be found among the available plugins, says where it is installed, and can be installed here.
- **An update** says whether it changed anything: `changed: true` when Claude reports `updateOutcome: "updated"`, `changed: false` when it reports `already_up_to_date`, and then no session has anything to catch up on. Any other answer leaves it unknown, and the change counts as made.
- **A marketplace's description of a plugin** is its own words: the details show it apart, quoted as the marketplace's ("The marketplace describes it as: …"), never among Agetor's lines about what the plugin holds. The CLI's `plugin install` question and `plugin details` quote it the same way, under "In the marketplace's words".

### Skills

A skill is on, off, shown to the user only, or listed by name only; that is `skillOverrides` in a settings file. A new skill is written to the account's `skills/` folder or the repository's `.claude/skills/`. The names `synced` and `anthropic-skills` are Claude's own and are refused. A skill synced from the claude.ai account is listed as such and is read-only, and a skill of a folder inside the repository (its name has a `:`) cannot be switched here, because Agetor knows no file that holds a switch for it under that name; `/skills` in Claude Code can.

An import is shown before it is made. The preview copies the files into `<dataDir>/claude-ext-imports/` and lists them with a hash of each; the import writes exactly those bytes or fails with `ext-changed`. For each skill the preview shows its `SKILL.md` as written (`agetor claude skills import --show-text`), what its header turns on (`turnsOn`), and marks the files a system can run: scripts and programs by a wide list of extensions, and files that start as a program whatever their name. The user picks the skills to import (`names` in the request, `--only <name>` once per skill on the CLI); none named is all of them. Previews are kept 10 minutes, four at most, one per window or command line and scope, and what a core that ended left there is removed at the next preview. Of two looks of one scope the newest wins, and the window keeps the last look of each scope when the form is closed. Limits: 1,000 files and 32 MB, and an existing skill is never replaced.

A folder that cannot be taken is left out with the reason, and the other skills stay importable: a plugin (it has a `.claude-plugin` folder, so Claude would load it as a plugin with all its parts; it is added from the Plugins tab), a reserved name, a link to a folder, a skill holding a symbolic link or anything that is not a regular file, a `SKILL.md` that cannot be read or is over 1 MB, a skill that does not fit the limits, and a second skill of the same name. From a folder on disk, a file Agetor may not read refuses the whole preview, since the copy of the folder stops there ("Agetor could not read all of …"); a Git address has no such file. A Git address is `https` or SSH, with no password and no user name but `git`, the one every Git host shares (`git@host:owner/repository.git`), and nothing after `?` or `#`. The clone takes the newest commit only, with no hooks, templates, submodules or prompts; it is stopped after 120 s, or as soon as it holds more than 1 GB on disk.

### Permission rules, folders and hooks

Claude has no command for these, so `settings-edit.ts` writes them. The lists come from the files; a live session adds the rows only it knows (managed settings, plugins). A rule is accepted exactly when Claude would take it, and refused with Claude's reason otherwise (`checkPermissionRule`, `src/shared/claude-permissions.ts`), because Claude leaves out a rule it refuses and goes on, so a Deny it refuses protects nothing. The form, the core (so the CLI too) and the launch cleanup of `hook-installer.ts` use that one check, and `host/claude-permission-rules.test.ts` compares it with the SDK's own. One thing more is asked of an allow rule only: a `*` in a name only after a server's full name. The bare forms Claude accepts for MCP tools (`mcp__my-server__get`, `mcp__github__*`) are valid rules.

### Account

Claude's own sign-in, started by the user: a link, then either Claude's callback or a code typed in. It shows which account is signed in. Neither the address nor the code is logged. When the sign-in on disk differs from what a helper answers (someone ran `/login` or `/logout` in a terminal), the account's helpers are replaced once. A running session keeps the sign-in it started with, so the app offers to restart it.

## Settings files

`settings-edit.ts` makes typed edits only: add or remove a rule or a folder, set a skill's state, add, change or remove a hook. It never takes a file's new content from a caller.

The files are the ones Claude reads for the folder the session runs in (`worktreePath ?? workdir`), as `settingsFoldersOf` (`settings-files.ts`) finds them:

| Scope | File |
|---|---|
| `user` | the account's `settings.json`; on a backup account of a stack, the first account's ([below](#accounts-in-a-stack)) |
| `own` | a backup account's own `settings.json`, listed as "Only <account>": its entries can be changed and removed, not added |
| `local` | `.claude/settings.local.json` where Claude keeps "Only me, this repository": the main checkout's, which Claude applies in every worktree, when the checkout, its `.git` and its `.claude` belong to the user Agetor runs as (not on Windows, not in a bare repository, a submodule's git folder or the home folder); otherwise the working folder's own. A worktree task's file in the worktree goes away with it, and the window says so (`localInWorktree`) |
| `local-worktree` | the working folder's own `.claude/settings.local.json`, which Claude reads too when it keeps "Only me" in the main checkout; entries there can be listed, changed and removed, not added |
| `project` | `.claude/settings.json` in the session's folder, a sub-folder of a repository included |

- **Refused, never repaired:** a file that is not strict JSON, or that could not be written back without changing something nobody edited (`ext-settings-unparsable`), a file reached through a symbolic link, at the file or at its `.claude` folder (`ext-settings-symlink`: Claude reads it, so its entries are listed, but none can be edited), and one over 1 MB. A write whose folder is gone answers `not-found`.
- **Where "Only me" is kept cannot always be told.** When the repository's roots cannot be read, the Permissions and Skills tabs and the CLI say so (`ext-settings-unknown-location`) instead of calling a file unreadable, and an edit of `local` is refused with `not-found`.
- **An account's folder is not a project's.** A folder whose `.claude` is where a Claude account keeps its own settings (a task in the home folder, or a folder whose `.claude` is an account's `CLAUDE_CONFIG_DIR`; real paths compared, case-blind on macOS and Windows) has no project or local file here: none is listed, and an edit, undo or remove of one is refused (`invalid`, `isAccountSettingsFolder`). Such a folder holds no project skills, and none can be made there. An edit of that file as the project's would go around the account's lock and its stack's copy.
- **Written in place, never through a link.** A repository's file is read and written through `task-dir-fs.ts` (`readClaudeDirFile`, `writeClaudeDirFile`, `removeClaudeDirFile`), which keeps the file's permission bits and a byte-order mark; a write or a remove runs in a shell that stands in the checked `.claude`, so a link swapped in after the check leads nowhere, and a folder put in the file's place before the move is emptied of the new file again. The shell reads a file's mode and size with BSD `stat` on macOS and GNU `stat` on Linux (`claudeDirStat`) ([security.md](security.md#claude-extensions)).
- **No lost edit.** The file is read again right before the write. If it changed, the edit is made once more on the new text, then given up (`ext-settings-conflict`). Writers of one file inside Agetor take turns (`withSettingsPathLock`, keyed by the real path); `hook-installer.ts` takes the same lock for Agetor's own hook entries.
- **Backups and undo.** The text before each edit is saved under `<dataDir>/claude-ext-backups/<hash of the path>/` (folder 0700, file 0600, the newest 20 per file). Undo puts it back only while the file still holds what the edit wrote.
- **Kept out of git.** When an edit creates a `.claude/settings.local.json` that git would show, `**/.claude/settings.local.json` is added to the repository's `info/exclude`. An undo leaves that line.

## Accounts in a stack

A change is made on the stack's **first** account and then copied to the others by the mirror ([harness-stacks.md](harness-stacks.md#mirror-config-only-never-login)), so the next copy cannot undo it (`account-write.ts`).

- **Asked first.** Before a change, the copy that would follow it is worked out dry (`mirrorReplacements` in `harness-mirror.ts`, the mirror's own decisions). What it would take from another account that only that account has is named, and the change is refused with `ext-stack-replaces` until the request accepts exactly that list ([Routes](#routes)). What the mirror wrote there itself is not the account's own. What a request accepted counts only while it runs: work it started that outlives it takes nothing from it.
- **A backup's own entries** are listed under "Only on <account>" (servers) or "Only <account>" (rules, folders, hooks) and can be changed and removed there (an `own` server edit, `?own=1` on a server's removal, the `own` file of a rule or hook; `--own` in the CLI). Such a change is made on that account only.
- **`mirrored`** is true only when every account of the stack has the change now. It is false for a change of one account's own entries, and when the copy left out what the change touched (for a settings edit, the first account's `settings.json`, or a key of it the edit changed (`changedSettingsKeys`); a key a backup edited that the first account dropped earlier does not count) or a whole account. A backup that shares the first account's config folder misses nothing. When the copy itself did not work, the answer carries the note "Copying it to the stack's other accounts did not work this time, so they do not have it yet."; a stack that keeps settings on its first account says nothing more. The CLI prints "Saved on A. It was not copied to B." or, for an own change, "Changed on X only."
- **Safe mirror mode** does not copy permission rules and hooks, so those are written to the first account like everything else, stay there, and the answer says `mirrored: false`. The on/off switches of skills and servers are copied in both modes.
- **Switching a server** in a session that runs on a backup account is done by Claude on that account. Agetor then makes the same switch on the first account and, once both accounts' locks are let go, marks the backup's as the mirror's own (`claimServerSwitch`). A copy that ran in between found the two entries equal and left the backup's alone.
- **Connectors and the sign-in** belong to one claude.ai account, so they are never copied.

`withAccountConfigLock` (`harness-mirror.ts`) keeps an edit and a mirror of the same account apart.

## Sessions that already run

Claude reads its configuration when it starts. `propagate.ts` marks each running session a change concerns and lets it catch up when no turn is open: at once for an idle session, else at the end of its turn. The turn is asked about again right before each change is sent, and Claude refuses a reload once a turn has started (`refuseIfBusy`), so a turn that opens meanwhile leaves the rest marked for its end. A session that catches up is held from release until it is done: the catch-up runs as a change of its own (`whileChangingAlone`), also when the request that started it has already answered. A core that restarted knows nothing of what its sessions missed, so it marks each of them once. A change on a stack reaches the sessions of every account of the stack; a change of one backup account's own file reaches only that account's.

| Change | What a session does |
|---|---|
| server, plugin, marketplace | hold sent again, configuration reloaded, edited servers reconnected, approvals compared |
| skill | skills reloaded |
| MCP sign-in | the server reconnected, in sessions of the same account |
| server switched | switched, in sessions of the same repository on every account of the stack: off everywhere, on only where the account has it stored on |
| approval | approved servers connected |
| rule, folder, hook, skill switch | nothing: Claude reads its settings files itself within about 3 s |

A reload can change the tools a cached conversation was built with, which makes the next message cost more. Such a reload is never made on its own. It waits, and the user picks **Apply now** or **From the next session**. A server left to the next session is remembered by its name and definition, so another one that waits later, or the same one edited again, is still shown. A reload that fails is tried three times, then waits for the user as well. A skill reload, a switch or a reconnect after a sign-in is given up after three lost answers, or at once when Claude refuses it. Waiting for a busy session is not a try.

**Restart session** ends the task's Claude process; the next message starts a new one that resumes the conversation. It is refused (`ext-busy`) while a turn is open or starting, a card waits, background work runs, the host's state is unknown or the task is being moved to another account. A message sent during the restart waits for the new process.

## What the app says about a task

`GET /claude-ext/overview` is kept by `notices.ts` and never starts a process: servers that wait for an approval, servers that stopped working or need a sign-in, requests of a server that wait for an answer, changes that wait, a useful restart and why, why a session started without MCP servers, the organization's policy notes, and the state of the stack's copies. A server counts as "needs attention" only when it has connected on this account before (`claude_ext_seen_servers`), so one that was never set up stays quiet. When several reasons for a restart hold, a sign-in is named first, because the Account tab offers the restart for it alone; a server that should not run keeps its own row in the servers list. A duplicate connector is offered a restart only while a restart would still help: each status read says it anew, and a pick, a cleared pick or a new check makes the sessions that offer it read again.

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
| `plugins/install`, `plugins/:id/` `update`, `turn-on`, `turn-off`, `uninstall` | `POST` |
| `marketplaces`, `marketplaces/:name`, `marketplaces/:name/update` | `POST`; `DELETE`; `POST` |
| `skills`, `skills/reload`, `skills/:name/state`, `skills/import/preview`, `skills/import` | `GET`, `POST`; `POST`; `PUT`; `POST`; `POST` |
| `rules`, `rules/remove`, `folders`, `folders/remove` | `GET`, `POST`; `POST`; `POST`; `POST` |
| `hooks`, `hooks/update`, `hooks/remove`, `settings/undo` | `GET`, `POST`; `POST`; `POST`; `POST` |
| `account`, `account/sign-in`, `account/sign-in/code`, `reload` | `GET`; `POST`; `POST`; `POST` |
| `jobs/:id` | `GET` |

- **Long work.** Every change can wait for a lock, a `claude` command, a copy to the stack's other accounts or a session, so the routes that change something are marked `long` in `routes.ts`, the edits of a settings file, of a skill and the undo included, and so is the import preview. Their answer is `ExtReply`: the result within 1.5 s, else `202 {pending: true, jobId}` while the work goes on. Reads hold the request open, as do the start and the cancel of a sign-in, an account sign-in code, a connector pick (`PUT census`), an answer to a server's request and **Restart session**. `GET /claude-ext/jobs/:id` gives the result, kept 10 minutes; a finished job also sends `claude_ext_changed`. The window shows a change as done only once its job has ended.
- **Stack question.** A change whose copy would replace what only another account of the stack has is refused with `ext-stack-replaces`, which lists what it would replace and carries an `accept` token. The same request sent again with `?acceptReplace=<accept>` (`ACCEPT_REPLACE_PARAM`) is made; a list that changed meanwhile is asked about again ([Accounts in a stack](#accounts-in-a-stack)). A question the user declines is not reported as a failure.
- **Account gate.** Every change passes the same check as an edit of the account's harness, for every account of the stack, and an undo also for the account whose file the backup belongs to ([security.md](security.md#claude-extensions)).
- **`session/apply` with no live session** answers `200` with nothing waiting and a `note`: the next session reads everything anyway.
- **Answers are redacted** a second time in `routes.ts`. The one exception is the entry of a server that waits for approval: it is shown as the repository wrote it, because the user approves what they can see.

Errors carry a `code` (`EXT_ERROR_STATUS` in `src/shared/claude-ext.ts`): `invalid` 400; `not-found` 404; `ext-no-session` 503; `ext-not-confirmed` 504; `ext-claude-failed` 502, with a `link` where one helps; and 409 for `ext-unsupported`, `ext-cli-too-old`, `ext-signin-unsupported`, `ext-busy`, `ext-held`, `ext-not-trusted`, `ext-server-off`, `ext-changed`, `ext-confirm-command`, `ext-stack-replaces`, `ext-settings-unparsable`, `ext-settings-conflict` and `ext-settings-symlink`. The database worker's own failures are 503 as on every route; any other failure is a plain 500, and only the error's name is logged.

## Command line

`agetor claude <command>` with `--task <id>` or `--harness <id>`:

```
mcp          ls | add --line - | add-json [<name>] - | edit <name> - [--own] | rm [--own] | on | off | reconnect
             login [--callback <url|->|--cancel|--no-wait] | logout | approve | reject | connector-add
             census [--check | --hide <connector> --for <server> | --clear --for <server>]
plugin       ls | install | update | enable | disable | uninstall | options [-] [--clear <key>]… | details
marketplace  ls | add | rm | update
skills       ls | reload | set <name> <on|off|user-invocable-only|name-only> | create
             import [--only <name>]… [--show-text]
permissions  ls | add | rm [--own] | add-dir | rm-dir [--own]
hooks        ls | add - | edit <id> - | rm
status | login [--code -|--no-wait] | reload | apply [--next-session] | restart | undo <backup-id>
asks | answer <id> (--accept [-]|--decline|--cancel)
```

`src/cli/usage.ts` has every flag. `mcp add-json` without a name adds every server of `{"mcpServers": {…}}` under its own name, after one question; the first that fails stops the rest, and both what was added and what was not tried are printed. A partial add exits 1; with `--json` it prints one document, `{added, failed, notTried}`. A no to the stack's question after some were added says "cancelled; added before: …" and exits 1. `--own` names a backup account's own entry. Secrets are read from stdin only: a header or an environment value given as an argument is refused, because every program on the computer can read another's arguments. A change is confirmed unless `--yes` is given, and refused when there is neither a terminal nor `--yes`. `--yes` accepts at most three commands a plugin asks to have confirmed, and at most three lists of what a change would replace on a stack's other accounts (`ext-stack-replaces`); without a terminal and without `--yes` such a change is not made. A stored secret an edit keeps while it goes somewhere else is printed even with `--yes`. A wait for a job reads the core's credentials again after a `401` (the core restarted) and keeps waiting through a `503`, a `504` or a lost connection. `mcp login --callback <url>` takes the address a sign-in ended on, which holds a code that works once; `--callback -` reads it from stdin, so it is in no process list. With `--json` a command prints one document; what goes wrong after it goes to stderr as text. Text that comes from a server, a plugin or a repository is printed through `src/shared/terminal-text.ts`.

## The window

`ClaudeExtDialog` is rendered once, in `App.tsx`, above Settings and below confirmations, with the tabs Servers, Plugins, Skills, Permissions, Hooks and Account. A click on the backdrop does not close it. Ways in: the [run panel](run-panel.md#claude-extensions) (a button, a notice, slash commands, old transcripts), the [composer](prompt-composer.md#the-way-into-the-extensions-manager) and an account's row in Settings → Harnesses.

- **One copy of the state.** `lib/claude-ext-store.ts` holds it for every surface. Reads and actions go in two lanes, one request at a time in each, so the manager never uses more than two of the webview's connections; a look the user asked for (details, a preview, a check) goes on the read lane, so it never waits behind a change. It polls every 5 s while a list is open and the window is visible, and opens no event stream of its own: `App.tsx` forwards `claude_ext_changed` to `publishClaudeExtChanged`.
- **What a row says is what Claude reports.** A server stored in a file that the session did not load is listed as "Not loaded in this session", with why: added after the session started, another server of its name in its place, or a session started with no MCP servers. An approval says "connected" only when Claude reports the server connected; otherwise it says it is starting, needs a sign-in (with **Sign in**), is switched off, did not connect, or that its state could not be read. A rule is checked in the form with Claude's own check before it is sent. A Remove that failed is shown under its row; a change made from a form that failed is shown in that form. The Hooks tab's line about hooks switched off says how many of the organization's hooks still run (`managedStillRun`).
- **Text fields** are the three wrappers in `fields.tsx` (`ExtTextField`, `ExtCodeField`, `ExtSecretField`), which have no microphone; a test fails on any other text field in this folder ([dictation.md](dictation.md)).
- **Focus stays inside.** Rows vanish under the user's hands (a server is removed, a notice is settled), so `focus-home.ts` names where the focus goes then, and a control that cannot be used now is `blocked`, not `disabled`, which would drop the focus.

## Deleting, archiving, removing

- **Delete and archive** of a task first close its helper session and let no new one start until the teardown is over. `claude` commands that run in its worktree get 10 s to finish (the three commands of an edit count as one), then they are ended; putting an entry back gets 10 s more ([task-lifecycle.md](task-lifecycle.md)). A pipeline's step or helper leaves its parent's folder alone.
- **An account that is switched off** has its helper sessions closed. The manager can still be opened for it.
- **An account that is removed** also loses its connector check and its "has connected before" rows. Approvals stay: they belong to the user, not to an account.
- **Quitting.** A helper session ends when the core's end of its stdin closes, however the core ended. Before a core exits (a quit, `agetor daemon stop`, a hand-off of the port, an idle exit), no new edit of a server or a settings file starts, and one under way gets at most `QUIT_CLAUDE_EXT_MS` (5 s, `quit-budget.ts`) to end (`claudeExtSettled`), beside the other quit steps; an edit cut short is put back from its file at the next start. A headless core does not idle out while the manager works: a change, a `claude` command, a request to a session or an open sign-in (`claudeExtWorking`, [always-on-host.md](always-on-host.md)).

## Tests

Unit tests sit beside each module. The `it-*.test.ts` files of `src/bun/claude-ext/` run real hosts and helper sessions against the Claude stub, and the browser tests are `e2e/claude-ext-*.spec.ts`. The stub's plugins, servers, rules and sign-ins, and the `backend.claude` helpers are in [testing-seams.md](testing-seams.md#the-claude-extensions-manager). No test runs the real `claude` or reads a real account folder.

## Known limits

- Nothing was tried against a real Anthropic account, real claude.ai connectors or a real MCP sign-in in a browser. The behavior of `claude` and the SDK it rests on was measured with synthetic servers and plugins (`scripts/claude-ext-facts.ts`).
- The duplicate check compares the address a connector reports with the plugin's. That the two are equal for real connectors is assumed, not measured. When they are not, the server is listed as "Choose a connector to hide".
- What happens when a parent of the working folder is one macOS protects (Documents, for example) was not measured. A `.mcp.json` that cannot be read there makes the session start without MCP servers.
- A user who set `enableAllProjectMcpServers` is asked about each server once all the same.
- **The hold covers `.mcp.json` only.** MCP servers that a repository's agent files declare are not held, and a trusted repository's own hooks run without a question, by the owner's decision ([security.md](security.md#claude-extensions)).
- Which definition Claude's own callback starts when a sign-in finishes after the definition changed is not measured; Agetor stops such a sign-in either way, and the stub plays both (`CLAUDE_STUB_EXT_AUTH_CONNECTS`, [testing-seams.md](testing-seams.md#the-claude-extensions-manager)).
- What `claude plugin configure` does with an empty value, which is how an option is cleared, is not measured: whether it clears a required option or refuses the save (`CLAUDE_STUB_EXT_CONFIGURE_BLANK`). Nor is the `updated` outcome of a plugin update: only `already_up_to_date` was seen.
- On Windows the file of a server edit is checked only to be a plain file: Windows has no owner id to compare and reports one mode for every file.
- The Windows paths have not been run on Windows.
- `/reload-plugins` sent as a message from the CLI or a phone goes to Claude as text and is not guarded by the hold.
- An error of a **plugin's** server can repeat a plugin option, the value behind a `${VAR}` or a value of an older definition: Agetor does not hold those, so it cannot take them out.
