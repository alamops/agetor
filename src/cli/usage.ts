import { COMPANION_ENABLED } from "../shared/build-flags.ts";
import { COLUMNS, OPENCODE_SERVER_MODES, SPEEDS, type Speed } from "../shared/types.ts";
import { isSpeed } from "../shared/speed.ts";
import { parseOpencodeServerInput } from "../shared/opencode.ts";
import { escapeControlChars, escapeFreeText } from "../shared/terminal-text.ts";
import { c, errln } from "./output.ts";

const COLUMN_IDS = COLUMNS.map((col) => col.id).join(", ");

/**
 * Per-command help blocks. `agetor <cmd> --help` prints the whole block;
 * `usageError(cmd)` throws just the first (`usage:`) line so a bad-argument
 * error stays concise. One source, so help and the error never drift.
 *
 * Each entry's FIRST line is a complete, standalone `usage:` line.
 */
export const USAGE: Record<string, string> = {
  add: `usage: agetor add [flags]   (no flags → guided wizard)

  Create a task.
    --title <s>        task title          --prompt <s> | --prompt-file <p>
    --agent <id>       harness id          --workdir <path>   git repo to run in
    --repo <path[=ref]>  a repository for this task (repeatable). With
                        --workdir, that path is the first repository and each
                        --repo adds one more; a path named twice counts once.
                        One repository is an ordinary task on that path. Two
                        or more share one workspace and need worktree
                        isolation (--isolation none is refused). A repo
                        without =ref starts from --base-ref, else its HEAD.
    --isolation <m>    worktree | none     --base-ref <ref>   branch base (default HEAD)
    --model <id>   --mode <id>   --effort <id>
    --speed <s>        off | fast | ultrafast (what the model offers: cursor
                        Fast variants, fx Gateway lanes); --fast = --speed
                        fast, --no-fast = --speed off — the later flag wins
    --max-mode | --no-max-mode   cursor Max Mode
    --profile <id|name>  launch from a saved agent profile (agetor profile ls) —
                        cannot combine with --agent/--model/--mode/--effort/
                        --speed/--fast/--max-mode, the profile defines them
    --pipeline <id|name> launch a pipeline (agetor pipeline ls) instead of a
                        single agent — cannot combine with --profile or any
                        of --agent/--model/--mode/--effort/--speed/--fast/
                        --max-mode
    --project <id|name>  the project the task belongs to (agetor projects ls):
                        its folders are the ones the task may use, and without
                        --workdir it is the one you are in, or its only one.
                        Left out, it is the only project that has the folders;
                        --no-project puts it in Earlier tasks
    --type <t>         task | subtask | epic | feature | bug | spike
    --ref <path>       attach a file/folder reference (repeatable)
    --issue <url>      seed title/prompt from a GitHub/GitLab issue + its thread
                        (needs --workdir, --repo, or cwd inside the repo;
                        --title/--prompt optional)
    --start            run immediately (creates in 'ready', not 'backlog')`,

  ls: `usage: agetor ls [filters]

  List tasks. Filters combine (substring match for --repo/--search):
    --column <c>   --agent <id>   --type <t>   --repo <s>   --search <s>
    --archived     archived only        --all   include archived
    --steps        also list hidden pipeline step and helper tasks (hidden by default)`,

  ps: `usage: agetor ps

  List running / blocked tasks only — the active subset of 'ls'.`,

  show: `usage: agetor show <task-id>

  Task details, run history (newest first), and any pending interactions.`,

  start: `usage: agetor start <task-id>

  Run a not-yet-run task. A finished task continues via 'send'; a running one
  stops via 'cancel'. In a project with a limit it may wait for a free place.`,

  send: `usage: agetor send <task-id> <message…> [--ref <path> …]

  Message a task. Resumes a finished task's session, or folds into the live turn
  if one is running. Blocked while the task is waiting on an answer. --ref
  attaches a file/folder (repeatable, made absolute); image refs are attached to
  the turn. --ref with no message sends just the attachment(s).

  "accepted … still getting ready" (a session that is still restoring or
  launching) is a promise, not a delivery: if the delivery later fails the app
  reports it and tries to restore the message to the task's saved-messages
  backlog (it says when that fails too) — the CLI cannot report that failure
  after it has exited. Check 'agetor show <id>' or the app if a reply never
  arrives.`,

  commit: `usage: agetor commit <task-id>

  Ask the agent to commit all changes and push the branch. Resumes the session
  like 'send'; refused while the task is still running.`,

  answer: `usage: agetor answer <task-id> [--reason <text>] [--skip]

  Answer a task that needs input — an interactive picker for AskUserQuestion
  options, a Claude host card or a permission request.
  OpenCode cards:
    --reason <text>  the reason sent with a Reject on a permission request, or
                     with --skip on a question. A reject WITHOUT a reason skips
                     the action and the agent continues without it; a reason you
                     give is passed to the agent. Rejecting also declines the
                     agent's other pending requests in that session.
                     Refused with Allow once / Always allow, and on a card that
                     takes no reason.
    --skip           skip an OpenCode question (the agent continues without an
                     answer; add --reason to tell it why).
  An Antigravity question takes --skip too, with no reason.
  A question that takes typed text has a '✎ Other' row. After you pick one
  option on such a question you are asked for an optional "Note (optional)":
  empty Enter sends the option alone, a note is sent with the option in one
  answer. In the dashboard (g), n on an option opens the same note box (Esc
  goes back); on a multiple choice it covers the ticked rows plus the
  highlighted one.`,

  resume: `usage: agetor resume <task-id> [--cancel]

  Continue an fx response paused after repeated Vercel AI Gateway rate-limit
  (HTTP 429) retries. No new prompt is sent — fx resumes from its own
  checkpoint. Only an fx task whose latest run ended paused this way
  qualifies; sending a new message instead discards the paused response.
    --cancel   call off a pending automatic resume without resuming now —
               the task stays paused`,

  commands: `usage: agetor commands <task-id>

  List the slash commands (/…) and MCP/skill extensions (@…) available to the
  task's agent in its workdir — the CLI view of the app composer's autocomplete.`,

  logs: `usage: agetor logs <task-id> [--no-follow] [--notify] [--rebuild]

  Stream the task's live conversation. --no-follow prints the current scrollback
  and exits. --notify (while following) rings a desktop notification + bell when
  the task succeeds / fails / starts waiting on you (macOS). --rebuild prints the
  latest run reconstructed from the on-disk claude JSONL (recovery).`,

  files: `usage: agetor files <task-id> [--json]

  List files the agent has sent you (SendUserFile) — basename, size, sent time,
  and full path, newest first. --json prints the raw array (empty when none).`,

  cancel: `usage: agetor cancel <task-id>

  Stop the active run. The session stays alive for follow-ups (claude-code).
  A task that waits for a free place in its project leaves the line instead.
  On a pipeline task, stops every currently-active step execution instead.`,

  shell: `usage: agetor shell <task-id> [--repo <name>] [--print]

  Open a shell in the task's worktree (or its workdir when isolation is off) —
  the terminal version of the app's worktree terminal. For a multi-repository
  task the shell opens at the workspace root; --repo <name> opens it inside one
  repository's worktree instead. --print / -p just echoes the directory, e.g.
  cd "$(agetor shell -p <id>)".`,

  edit: `usage: agetor edit <task-id> [flags]   (at least one flag)

  Patch a task. Changing model / mode / effort applies to a live session mid-run.
  A task bound to an agent profile refuses agent/mode/model/effort/speed/max-mode
  edits (409) — pass --detach-profile first (or alongside) to
  unlock them.
    --title <s>   --prompt <s> | --prompt-file <p>   --agent <id>   --workdir <p>
    --model <id>   --mode <id>   --effort <id>   --type <t>   --column <c>
    --speed <s>   off | fast | ultrafast; --fast = --speed fast, --no-fast =
                  --speed off — the later flag wins
    --max-mode | --no-max-mode   cursor Max Mode
    --detach-profile   unbind from the task's agent profile (keeps its values)
    --remove-repo <name>   remove a repository from a multi-repository task
                  (repeatable). Its clean checkout is detached and its branch
                  is kept; uncommitted changes, a running task, a pipeline step
                  or its last repository refuse it. Not undoable from here.

  Changing --agent to another account in the task's stack needs the run
  stopped; 'agetor switch-account <id>' instead waits for the end of the turn.`,

  move: `usage: agetor move <task-id> <column>   (columns: ${COLUMN_IDS})

  Move a task between columns (mark done = move <id> done).`,

  archive: `usage: agetor archive <task-id> [--discard-changes]

  Archive a done task (unarchive <id> to restore). Archiving removes the
  task's worktree; its branch and commits are kept, and unarchive re-creates
  the worktree from them. When the worktree has uncommitted changes the
  archive is refused, unless --discard-changes says to throw them away.

  The command waits for the removal and lists what it removed and kept, with
  a ! line if a checkout is still on disk. --json prints the archived task
  with the outcome under "teardown".`,

  unarchive: `usage: agetor unarchive <task-id>

  Restore an archived task. Its worktree is re-created from the branch the
  archive kept, and the command shows where.`,

  diff: `usage: agetor diff <task-id> [--repo <name>]

  Show the task's git diff (worktree vs its pinned base ref). A
  multi-repository task prints every repository by default; --repo picks one.`,

  rm: `usage: agetor rm <task-id> [--yes]

  Delete a task, its worktree, and its branch. --yes skips the confirmation.`,

  projects: `usage: agetor projects <ls [--all] | show <ref> | say <ref> <message…> | chat <ref> | answer <ref> | lead <ref> [flags] | notes <ref> | add <name> [flags] | edit <ref> [flags] | archive <ref> | unarchive <ref> | rm <ref> --yes>

  Manage projects: a saved selection of folders, skills, pipelines and profiles
  that tasks are started in. <ref> is a project's name or id. Deleting one
  keeps its tasks. The number of tasks that may run at once is set in the app.
  The saved folders themselves are under 'agetor folders'.`,

  folders: `usage: agetor folders <ls | add <path> [--name <n>] | rm <path> | branches <path>>

  Manage the folders Agetor knows: projects and the new-task picker offer them.`,

  clone: `usage: agetor clone <url> [--provider github|gitlab|bitbucket] [--dest <path>] [--no-eli5]

  Clone a repository and register it as a new project — the CLI view of the
  app's "Clone repository" dialog. <url> accepts https://…, git@host:owner/repo
  (or ssh://…) for GitHub, GitLab (including self-hosted), and Bitbucket
  Cloud, or bare 'owner/repo' shorthand (resolved against --provider, default
  github). A private https repo falls back to the token stored in Settings →
  Git host tokens when an anonymous clone is refused.
    --provider <p>   github | gitlab | bitbucket — only disambiguates
                      shorthand; a full URL's own detected provider wins
    --dest <path>     destination folder (default: ~/<repo-name>)
    --no-eli5         skip creating + starting the explainer task that
                       otherwise writes ELI5.md at the clone's root
  Ctrl+C cancels an in-flight clone (the partial checkout is removed).`,

  "switch-account": `usage: agetor switch-account <task-id> [--cancel]

  Move a task in a harness stack to the next usable account (forward from its
  current one, wrapping), keeping the conversation. An idle task moves now; a
  task with a live run schedules the switch for the end of the turn (pressing
  Stop drops it). --cancel undoes a scheduled switch. Refused (with a reason
  per account) when no account can take it or background agents hold the task.
  Unlike 'agetor edit --agent', this stays inside the task's stack.`,

  harness: `usage: agetor harness <ls | add <id> … | edit <id> … | enable <id> | disable <id> | rm <id> | stack <sub> | cooldown clear <id> | restore <id> | shell <id>>

  Manage agent harnesses (aliases / parallel accounts).
  Run 'agetor harness add --help' / 'edit --help' for their flags;
  'agetor harness stack --help' manages an ordered account train (automatic
  failover at a provider limit; ls/show/create/edit/preview/history/rm);
  'agetor harness cooldown clear <id>' clears a cooldown; 'agetor harness
  restore <id>' puts back what a stack mirror replaced; 'agetor harness shell
  <id>' opens a shell with the harness env for login. 'harness ls' shows each
  account's cooldown (reason and reset) and its 5-hour / weekly quota.`,

  "harness cooldown": `usage: agetor harness cooldown clear <account> [--model <id>]

  Clears every cooldown on the account (the account-wide row and every
  model's); --model clears one model's only. Tasks waiting on the cooldown
  are re-armed.
  The provider may still refuse until its own reset; the cooldown only stops
  Agetor skipping the account.`,

  "harness restore": `usage: agetor harness restore <account> [--yes]

  Undo a stack mirror on an account: put back every original file or key the
  mirror replaced, remove what it added (if you haven't edited it since), and
  forget its provenance. An account that is currently a backup in a stack asks
  for --yes: the next mirror re-applies the primary's config.`,

  profile: `usage: agetor profile <ls | show <ref> | add <name> … | edit <ref> … | duplicate <ref> [--name <name>] [--with-tasks] | rm <ref> | export <ref> [--out <file|->] [--force] | import <file|-> […]>

  Manage agent profiles — a reusable harness + model + effort + mode +
  instructions + skills preset — pick one at launch with 'agetor add --profile'.
  <ref> is a profile id or its (unique, case-insensitive) name.
  Run 'agetor profile add --help' / 'edit --help' / 'duplicate --help' for their flags, and
  'export --help' / 'import --help' for moving profiles between machines.`,

  export: `usage: agetor export [--project <ref>]… [--profile <ref>]… [--pipeline <ref>]… [--all] [--out <file|->] [--force]

  Write projects, Agents (agent profiles) and Pipelines to one portable JSON
  bundle. A project brings its Pipelines and Agents, and a Pipeline every
  Agent its steps use. A project's folders, notes, limits and permissions
  stay out of the file.
  Each Agent records its harness id and the harness kind it wraps, so an
  import on a machine without that account falls back to the built-in
  harness of the same kind.
    --project <ref>   a project (id or name); repeatable
    --profile <ref>   an Agent (id or unique name); repeatable ('--agent' is an alias)
    --pipeline <ref>  a Pipeline (id or unique name); repeatable
    --all             every Agent and every Pipeline
    --out <file|->    write to a file instead of stdout ('-' is stdout)
    --force           overwrite an existing --out file (refused otherwise)
  Without --out, stdout is the bundle file itself; with --json it is
  { filename, counts, warnings, bundle } (or { written, counts, warnings }
  with --out). Re-import with 'agetor import <file>'.`,

  import: `usage: agetor import <file|-> [--dry-run] [--harness-map <fileId>=<localId>]… [--name <n>] [--enable-harnesses] [--yes]

  Import a bundle written by 'agetor export' (or a legacy 'pipeline export'
  file; '-' reads stdin). In a terminal it first prints what it will create
  — each Agent's harness, skills and instructions — and asks before
  importing (No or Esc imports nothing; Ctrl+C exits 130). Everything is
  created in one step, or nothing is.
  New ids are always assigned; a name that's already taken becomes
  "Name (imported)". A project comes without folders: pick them afterwards.
  An Agent whose harness isn't on this machine binds to
  the built-in harness of the same kind, with a warning.
    --dry-run              show what would be created, renamed and bound
    --harness-map <a>=<b>  bind Agents on file harness <a> to local harness <b>
                           (repeatable; required for a harness kind this
                           version doesn't know)
    --name <n>             name for the file's only project (or, without
                           projects, its only Pipeline, or its only Agent)
                           — must be free
    --enable-harnesses     enable a disabled harness the Agents land on
    --yes, -y              import without asking (scripts, stdin and --json
                           never ask)`,

  "profile export": `usage: agetor profile export <ref> [--out <file|->] [--force]

  Export one Agent as a bundle — same format and flags as 'agetor export --profile <ref>'.`,

  "profile import": `usage: agetor profile import <file|-> [--dry-run] [--harness-map <fileId>=<localId>]… [--name <n>] [--enable-harnesses] [--yes]

  Import a bundle — same as 'agetor import' (see 'agetor import --help').`,

  // Subcommand-keyed blocks ("<cmd> <sub>") back both `agetor <cmd> <sub> --help`
  // and that subcommand's bad-argument error. Trivial subcommands (harness
  // enable/disable/rm, folders rm/branches) fall back to the command block.
  "folders add": `usage: agetor folders add <path> [--name <name>]

  Add a folder to the list projects and the new-task picker offer.`,

  "projects add": `usage: agetor projects add <name> [--folder <path[=branch]>]… [--skill <name>]… [--pipeline <ref>]… [--profile <ref>]… [--instructions <text> | --instructions-file <file|->] [--orchestrator on|off] [--autonomy run|propose]

  Create a project. A folder must be a saved one ('agetor folders add <path>').
    --folder <path[=branch]>  a folder its tasks may work on, and the branch
                              they start from (default: the one checked out)
    --skill, --pipeline, --profile  what its tasks may use (repeatable)
    --instructions            standing instructions of the project
    --orchestrator <on|off>   talk to an orchestrator, or keep a board and start
                              tasks yourself (default: what Settings says)
    --autonomy <run|propose>  whether the tasks its orchestrator makes start by
                              themselves (default), or wait for you to start them`,

  "projects edit": `usage: agetor projects edit <ref> [--name <name>] [--folder <path[=branch]> | --no-folder <path>]… [--skill <name> | --no-skill <name>]… [--pipeline <ref> | --no-pipeline <ref>]… [--profile <ref> | --no-profile <ref>]… [--instructions <text> | --instructions-file <file|->] [--orchestrator on|off] [--autonomy propose]

  Change a project. Each flag adds to its list, and its --no- form takes out.
  Tasks that run already keep what they started with.
    --orchestrator <on|off>   off ends its session and brings a board in the app.
                              Its chat is kept, and on again it goes on
    --autonomy propose        the tasks its orchestrator makes wait for you to
                              start them. Only the app turns that off, and only
                              the app sets limits`,

  "projects stop": `usage: agetor projects stop <ref>

  Stop all: end every task of the project and the turn of its orchestrator,
  which then does nothing until you write to it.`,

  "projects say": `usage: agetor projects say <ref> <message…> [--ref <path>]…

  Write to the project's orchestrator, the agent that knows its folders, tasks,
  pipelines and profiles. The first message starts the conversation.
    --ref <path>     add a file or folder to the message (repeatable)`,

  "projects chat": `usage: agetor projects chat <ref> [--no-follow] [--notify]

  Print the conversation with the project's orchestrator and follow it.
  --no-follow prints what is there and exits.`,

  "projects answer": `usage: agetor projects answer <ref> [--skip]

  Answer what the project's orchestrator asked you. --skip leaves its questions
  unanswered, and it goes on by itself.`,

  "projects lead": `usage: agetor projects lead <ref> [--agent <harness>] [--model <id>] [--effort <id>]

  Which harness, model and effort the project's orchestrator runs on, and
  another one with the flags. The conversation goes on with it, after the turn
  that is under way.`,

  "projects notes": `usage: agetor projects notes <ref> [add <text…> | edit <note-id> <text…> | rm <note-id>]

  What the project's orchestrator and you want remembered. Without a command it
  prints the notes. Every task the orchestrator prepares gets them.`,

  "harness add": `usage: agetor harness add <id> --label <label> [--kind claude-code] [--home <abs>] [--bin <abs>] [--env KEY=VAL …] [--profile-mcp | --no-profile-mcp]

  Create an agent harness — an alias, or a parallel account via a per-harness $HOME.
  --profile-mcp / --no-profile-mcp (fx only; default on): load the MCP servers
  from your own fx profile into each task's session (fx 0.0.13 or later).
  Last flag wins.`,

  "harness edit": `usage: agetor harness edit <id> [--label …] [--home <abs>|none] [--bin <abs>|none] [--env KEY=VAL …] [--profile-mcp | --no-profile-mcp] [--yes]

  Update a harness; pass 'none' to clear --home / --bin. --profile-mcp /
  --no-profile-mcp (fx only) toggles loading your fx profile's MCP servers —
  also accepted on a built-in harness.
  A --home / --env edit that moves the account away from a config folder the
  stack config mirror keeps records and saved originals for is refused (the
  next mirror would drop them, and Restore could no longer put the originals
  back); --yes saves it anyway.`,

  "harness shell": `usage: agetor harness shell <id>

  Open your shell with the harness's env applied (CLAUDE_CONFIG_DIR / HOME, custom
  env, bin on PATH). Run 'claude /login' (or 'codex login', 'opencode auth login')
  here to authenticate a parallel account against its own config. Ctrl-D to exit.`,

  "harness stack": `usage: agetor harness stack <ls | create <label> … | show <stack> | edit <stack> … | preview <stack> | history <stack> | rm <stack>>

  <stack> is its id, its exact label, or a unique id prefix (a label shared by
  two stacks is refused, naming both ids).

  Stack same-kind accounts into an ordered train: position 1 is the primary,
  the rest are backups. A turn that hits the primary's provider limit settles
  and continues automatically on the next usable account with the conversation,
  config, MCP servers and skills preserved. Each member keeps its own login.
  Run 'agetor harness stack create --help' / 'edit --help' for their flags.
  'ls' and 'show' list each member's cooldown (reason, reset, provider
  message) and its 5-hour / weekly quota with the snapshot age.`,

  "harness stack create": `usage: agetor harness stack create <label> --kind <claude-code|codex> --member <id> --member <id> [--mirror full|safe] [--dry-run] [--yes]   (--label <label> instead of the positional label is also accepted; pass one or the other, not both)

  Members are ordered: the first --member is the primary, the rest are the
  train's backups. --kind defaults to claude-code. --mirror (default full)
  copies the primary's config tree to the backups: full mirrors everything
  eligible. Safe skips settings hooks, permissions, status line and helper
  commands (Codex: notify); plugins, MCP servers and the on/off switches of
  skills and servers are still mirrored.
  Before saving, the mirror is previewed. --dry-run prints the preview and
  saves nothing. If the save would overwrite or remove files on a backup
  account (originals are backed up first), it refuses until you pass --yes.`,

  "harness stack show": `usage: agetor harness stack show <stack>

  Show one stack's members, their order, any cooling state (reason, reset and
  the provider's message), quota and its warnings.`,

  "harness stack edit": `usage: agetor harness stack edit <stack> [--label <label>] [--kind claude-code|codex] [--member <id> ...] [--add <account>] [--remove <account>] [--move <account>:<position>] [--mirror full|safe] [--dry-run] [--yes]

  Replace the member list when --member is given (first = primary), or adjust
  it with --add (appended), --remove and --move (1-based position, 1 = primary);
  those three repeat and apply in order, and cannot be mixed with --member.
  Rename the stack with --label, change the harness kind with --kind, and/or
  change the mirror mode with --mirror. Safe skips settings hooks, permissions,
  status line and helper commands (Codex: notify); plugins, MCP servers and the
  on/off switches of skills and servers are still mirrored.
  A change to the members, kind or mirror mode is previewed first: --dry-run
  prints the preview and saves nothing; a save that would overwrite or remove
  files on a backup account refuses until you pass --yes (originals are backed
  up). A flag already at the stack's value is left out of the edit, so an edit
  that changes nothing saves and mirrors nothing. If the stack was edited
  elsewhere since it was read, the edit is refused; re-run it.`,

  "harness stack preview": `usage: agetor harness stack preview <stack>

  Print what the stack's mirror would change on each backup account: files
  added / updated / removed, keys changed (names only), what would be backed
  up first, what is kept because the backup edited it, and warnings.`,

  "harness stack history": `usage: agetor harness stack history <stack> [--limit <n>] [--before <cursor>]

  List the stack's account moves and blocked outcomes, newest first (limit,
  retry, manual, scheduled, unavailable, back to primary, resumed after
  restart, blocked), each with its task. When more remain, the last line gives
  the --before cursor. --json prints the page { events, nextCursor }.`,

  "harness stack rm": `usage: agetor harness stack rm <stack>

  Remove a stack. The accounts themselves are kept; the stack's account-switch
  history is deleted too.`,

  "profile add": `usage: agetor profile add <name> --harness <id> --model <id> [--effort <id>] [--mode <id>] [--speed off|fast|ultrafast] [--max-mode|--no-max-mode] [--instructions <text> | --instructions-file <path|-> ] [--purpose <text>] [--browser on|off] [--skill <name> …]

  Create a reusable agent profile. --harness and --model are required.
  --instructions-file - reads instructions from stdin. --skill is repeatable.
  --purpose says what the agent is for: when a project should use it, and when
  not. --browser off keeps the browser from its tasks.
  --fast is the same as --speed fast and --no-fast as --speed off; when
  several speed flags are given, the later one wins.`,

  "profile edit": `usage: agetor profile edit <ref> [--name <new>] [--harness <id>] [--model <id>] [--effort <id>] [--mode <id>] [--speed off|fast|ultrafast] [--max-mode|--no-max-mode] [--instructions <text> | --instructions-file <path|-> ] [--purpose <text>] [--browser on|off] [--skill <name> …] [--clear-skills]   (at least one flag)

  Update a profile. --skill appends to the existing skill list unless
  --clear-skills is also given (then the list is replaced). --fast is the
  same as --speed fast and --no-fast as --speed off; the later one wins.`,

  "profile duplicate": `usage: agetor profile duplicate <ref> [--name <name>] [--with-tasks]

  Create a copy of an agent profile immediately. The copy is named
  "<name> (copy)" unless --name overrides it. --with-tasks also copies the
  profile's non-archived, non-pipeline tasks as new backlog cards bound to the
  new agent. Runs and worktrees are not copied. A task checked out on an
  existing branch is left on the original and reported in the output. The
  original agent is unchanged.
  Edit the copy afterwards with 'agetor profile edit'.`,

  pipeline: `usage: agetor pipeline <ls | show <ref> | edit <ref> --purpose <text> | rm <ref> | export <ref> [--out <file|->] [--force] | import <file|-> […] | retry <task> [--from <task>] | advance <task> [--next <step>… | --finish] [--from <task>] | review <task> (--accept | --return --comment <text>) [--comment <text>] [--next <step>…] [--step <step>] [--mode fresh|resume] | restart <task> | status <task>>

  Manage pipelines — named graphs of agent-profile-bound steps launched as
  one board task (built in the app's Pipelines editor; the CLI moves them
  around) — and control a pipeline TASK's run.
    ls / show / edit / rm / export / import
                                        take a pipeline <ref> (id, or its
                                        unique case-insensitive name)
    retry / advance / review / restart / status take a pipeline TASK <ref>
                                        (id or short-id prefix, like every
                                        other task-targeting command; a
                                        hidden step or helper task's id is refused —
                                        target its pipeline task instead)
    review decides a pending human gate (accept, or return to the previous
                                        step with a required comment).
  Launch a pipeline with 'agetor add --pipeline <id|name>'.`,

  "pipeline edit": `usage: agetor pipeline edit <ref> --purpose <text>

  Say what the pipeline is for: when a project should use it, and when not.
  --purpose "" clears it. Its steps are edited in the app.`,

  "pipeline export": `usage: agetor pipeline export <ref> [--out <file|->] [--force]

  Print (or write to --out; '-' is stdout) the pipeline as an agetor bundle:
  the pipeline plus every Agent its steps and delegations use, each with its
  harness id and kind — same format as 'agetor export --pipeline <ref>'.
  Re-importable with 'pipeline import' or 'agetor import'. Refuses to
  overwrite an existing --out file unless --force.`,

  "pipeline import": `usage: agetor pipeline import <file|-> [--dry-run] [--harness-map <fileId>=<localId>]… [--name <n>] [--enable-harnesses] [--yes]

  Import a bundle ('-' reads stdin) — same as 'agetor import' (see 'agetor
  import --help'): in a terminal it prints what it will create and asks
  first; --yes (-y) skips the question. --name names the file's only
  pipeline. A legacy pipeline file (from before bundles) still imports: a
  step Agent id that doesn't exist here is matched by the file's
  profileName hint when exactly one local Agent has that name, else
  reported.`,

  "pipeline retry": `usage: agetor pipeline retry <task-id> [--from <step-task-id-or-prefix>]

  Retry the pipeline run's currently blocked (or cancelled) step
  execution(s). 409 unless the run is actually blocked or cancelled. --from
  narrows the retry to one specific active execution (its step task's id or
  a unique prefix of it — 'agetor pipeline status' lists them); omitted,
  every eligible execution plus every pending run-level block is retried.`,

  "pipeline advance": `usage: agetor pipeline advance <task-id> [--next <step-name-or-id> …] [--finish] [--from <step-task-id>]

  Manually resolve what a pipeline run is currently waiting on. --next
  (repeatable) names the step(s) to run next — matched against the run's
  snapshot graph by step name, then step id, then an edge label (the same
  precedence a step's own handoff 'next' gets); --finish ends the run here
  with no next step. Exactly one of --next / --finish is required. --from targets a
  specific blocked/awaiting execution when more than one is in play (e.g. a
  fan-out); omitted, the sole such execution is used.`,

  "pipeline review": `usage: agetor pipeline review <task-id> (--accept | --return) [--comment <text>] [--next <step> …] [--step <step>] [--mode fresh|resume]

  Decide the pipeline run's pending human review (a human step). --accept
  continues through the gate's outgoing edges; its comment is optional and is
  carried to the next step as trusted review feedback. --return re-runs the
  gate's previous step and requires --comment explaining what to change;
  --mode fresh (default) starts a new execution, resume re-arms the existing
  step task. --next picks the target(s) for a gate with several outgoing
  choices (required when the gate is 'choose' or 'choose-some' with more than
  one edge; repeat it to start several of a 'choose-some' gate; not valid
  on a single-edge or 'all' gate). --step names the gate when several are
  pending. 'agetor pipeline status <task-id>' lists pending gates.`,

  "pipeline restart": `usage: agetor pipeline restart <task-id>

  Restart the pipeline run from its start step, discarding current progress.`,

  "pipeline status": `usage: agetor pipeline status <task-id>

  Print the pipeline task's run status, blocked entries, pending human
  reviews (gates), active step executions, and full step history. Decide a
  pending gate with 'agetor pipeline review <task-id>'.`,

  claude: `usage: agetor claude <mcp | plugin | marketplace | skills | permissions | hooks | status | login | reload | apply | restart | undo | asks | answer> … (--task <id> | --harness <id>)

  Claude's MCP servers, plugins, skills, permission rules, hooks and account:
  the CLI view of the app's extensions window.
    --task <id>      the account and the repository of a task; its running
                     session takes the change
    --harness <id>   one Claude account, with no repository
    --scope <s>      where a change is kept: user (all my projects, the default),
                     local (only me, this repository) or project (shared with the
                     project, in its files). local and project need --task.
    --yes, -y        do not ask. Without it, whatever can make a program run is
                     shown and asked about, and refused when there is no
                     terminal to ask in.
    --json           print the answer of the core
  Stacks: a change made on one account of a Claude stack is copied to the
  others. When that copy would replace entries only another account has, they
  are listed by account and asked about, and the change is sent again with your
  yes; the question comes back when the list changed in between. --yes accepts
  them (and gives up after 3 lists that keep changing); with no terminal and no
  --yes nothing is changed and the command exits 1. An account's own entries,
  marked "only <account>" in ls, are not copied: rm and edit reach them with
  --own (mcp, permissions) or by their id (hooks).
  Definitions, pasted commands, option values and codes are read from stdin,
  written as '-', because every program on this computer can read arguments.
  A name that starts with '-' goes last, after '--'; as the value of a flag it is
  attached: --for=<name>.
    agetor claude mcp --help          the verbs of one area
    agetor claude mcp add --help      one verb`,

  "claude mcp": `usage: agetor claude mcp <ls | add | add-json | edit | rm | on | off | reconnect | login | logout | approve | reject | connector-add | census> … (--task <id> | --harness <id>)

  ls                          list the servers, with status and source
  add --line -                add from a pasted "claude mcp add …" command
  add-json [<name>] -         add from a JSON definition, or several named ones
  edit <name> -               replace a definition
  rm <name>                   remove a server
  on | off <name>             switch a server for one repository
  reconnect <name>            connect a server again
  login | logout <name>       sign in to a server, or out of it
  approve | reject <name>     decide about a server of the repository's .mcp.json
  connector-add <name> <url>  add a claude.ai connector
  census                      connectors that stand in for a plugin's server`,

  "claude mcp ls": `usage: agetor claude mcp ls (--task <id> | --harness <id>)

  List the MCP servers with their status, where they come from and their number
  of tools, and what is to be done about the ones that do not run.`,

  "claude mcp add": `usage: agetor claude mcp add --line - (--task <id> | --harness <id>) [--scope user|local|project] [--client-secret] [--yes]

  Add a server from the "claude mcp add …" command its documentation gives,
  read from stdin. Nothing in it is run. Shows what is added and asks.
  --scope wins over the one in the command. With --client-secret, the last line
  of stdin is the OAuth client secret. -H, --header, -e and --env are refused as
  arguments: they belong in the command on stdin.
    pbpaste | agetor claude mcp add --line - --harness <id>`,

  "claude mcp add-json": `usage: agetor claude mcp add-json [<name>] - (--task <id> | --harness <id>) [--scope user|local|project] [--client-secret] [--yes]

  Add a server from its JSON definition, read from stdin: the definition alone
  or inside {"mcpServers": {…}}. Shows what is added and asks. With
  --client-secret, the last line of stdin is the OAuth client secret.
  Without <name>, every server of {"mcpServers": {…}} is added under its own
  name, one after the other, after one question; the first that fails stops
  the rest, what was added and what was not tried are both printed, and the
  command fails. With --json that is one document: {added, failed, notTried}.
  --client-secret takes one server only.`,

  "claude mcp edit": `usage: agetor claude mcp edit <name> - (--task <id> | --harness <id>) [--scope user|local|project] [--own] [--client-secret] [--yes]

  Replace a server's definition with the JSON on stdin. Shows the old and the
  new one and asks; the definition stored is the one shown. A value left as
  ••• (as 'ls --json' shows it) keeps what is stored there; a header, variable,
  argument or key left out is removed. When a kept value would go to another
  address or program, that is said before the question, and with --yes too.
  --scope is needed only when the name is stored in several places; --own
  picks the entry that is this account's own, not its stack's.`,

  "claude mcp rm": `usage: agetor claude mcp rm <name> (--task <id> | --harness <id>) [--scope user|local|project] [--own]

  Remove a server. --scope is needed only when the name is stored in several
  places; --own picks the entry that is this account's own, not its stack's.`,

  "claude mcp on": `usage: agetor claude mcp on <name> --task <id>

  Switch a server on for the task's repository on this account, in every task
  and in the terminal.`,

  "claude mcp off": `usage: agetor claude mcp off <name> --task <id>

  Switch a server off for the task's repository on this account, in every task
  and in the terminal.`,

  "claude mcp reconnect": `usage: agetor claude mcp reconnect <name> (--task <id> | --harness <id>)

  Connect a server again. Exits 1 when it fails.`,

  "claude mcp login": `usage: agetor claude mcp login <name> (--task <id> | --harness <id>) [--callback <url|-> | --cancel | --no-wait]

  Print the address to sign in to a server and wait until it is connected.
  Ctrl+C or --no-wait leaves the sign-in open. --callback takes the address the
  browser ended on when that page did not load; it holds a code that works once,
  so '-' (stdin) is the safer form. --cancel gives the sign-in up. An address
  with a user name or a password in it, or that is no web address, is not
  printed; the command then exits 1 without waiting (not with --json, which
  prints the address as Claude gave it).`,

  "claude mcp logout": `usage: agetor claude mcp logout <name> (--task <id> | --harness <id>)

  Sign out of a server.`,

  "claude mcp approve": `usage: agetor claude mcp approve <name> --task <id> [--folder <path>] [--yes]

  Let a server of the repository's .mcp.json start. Shows its whole definition
  and asks. The approval is for this definition: another one needs a new one.
  --folder says which file when several define the name.`,

  "claude mcp reject": `usage: agetor claude mcp reject <name> --task <id> [--folder <path>]

  Keep a server of the repository's .mcp.json from starting.`,

  "claude mcp connector-add": `usage: agetor claude mcp connector-add <name> <url> (--task <id> | --harness <id>) [--yes]

  Add a connector to the claude.ai account, for every device that uses it. Shows
  it and asks. An address that holds a credential (a user name, a password, a
  token in its path, a value after ? or #) is refused.`,

  "claude mcp census": `usage: agetor claude mcp census (--task <id> | --harness <id>) [--check | --hide <connector> --for <server> | --clear --for <server>]

  Show which claude.ai connectors have the same address as a plugin's server and
  are hidden so that the plugin's one runs. --check looks again. --hide with
  --for says which connector stands in for a server Agetor could not match, or
  picks another one; --clear with --for takes that choice back and shows the
  connector again.`,

  "claude plugin": `usage: agetor claude plugin <ls | install | update | enable | disable | uninstall | options | details> … (--task <id> | --harness <id>)

  ls                          list installed and available plugins
  install <id>                install one (<plugin>@<marketplace>)
  update <id>                 update one
  enable | disable <id>       switch one on or off
  uninstall <id>              remove one
  options <id> [-]            show its options, set some from stdin, or --clear
  details <id>                what it contains`,

  "claude plugin ls": `usage: agetor claude plugin ls (--task <id> | --harness <id>)

  List the installed plugins, then the ones the marketplaces offer.`,

  "claude plugin install": `usage: agetor claude plugin install <id> (--task <id> | --harness <id>) [--scope user|local|project] [--yes]

  Show what the plugin contains and where it comes from, ask, and install it.
  When it wants to run a command to install itself, the command is shown whole
  and asked about too; --yes accepts that as well.`,

  "claude plugin update": `usage: agetor claude plugin update <id> (--task <id> | --harness <id>) [--scope user|local|project] [--yes]

  Update a plugin. When the update wants to run a command, the command is shown
  whole and asked about; --yes accepts it. Says whether a newer version was
  installed, or that Claude did not tell.`,

  "claude plugin enable": `usage: agetor claude plugin enable <id> (--task <id> | --harness <id>) [--scope user|local|project]

  Switch an installed plugin on.`,

  "claude plugin disable": `usage: agetor claude plugin disable <id> (--task <id> | --harness <id>) [--scope user|local|project]

  Switch an installed plugin off. It stays installed.`,

  "claude plugin uninstall": `usage: agetor claude plugin uninstall <id> (--task <id> | --harness <id>) [--scope user|local|project]

  Remove a plugin.`,

  "claude plugin options": `usage: agetor claude plugin options <id> [-] (--task <id> | --harness <id>) [--clear <key>]…

  Show a plugin's options and the values each takes. With '-', set some from a
  JSON object on stdin; an option it does not name keeps its value:
    {"region": "eu", "verbose": true}
  --clear <key> (repeatable) takes an option's stored value away, alone or
  with '-'; a key cannot be both set and cleared.`,

  "claude plugin details": `usage: agetor claude plugin details <id> (--task <id> | --harness <id>)

  Show where a plugin comes from and what it contains.`,

  "claude marketplace": `usage: agetor claude marketplace <ls | add | rm | update> … (--task <id> | --harness <id>)

  ls              list the marketplaces plugins are installed from
  add <source>    add one: owner/repository, a git address or a folder
  rm <name>       remove one
  update <name>   read its list of plugins again`,

  "claude marketplace ls": `usage: agetor claude marketplace ls (--task <id> | --harness <id>)

  List the marketplaces. --json prints the plugins with them.`,

  "claude marketplace add": `usage: agetor claude marketplace add <source> (--task <id> | --harness <id>) [--scope user|local|project] [--yes]

  Add a marketplace: owner/repository, a git address or a folder (a relative one
  starts with ./). Shows it and asks. An address that holds a credential is
  refused.`,

  "claude marketplace rm": `usage: agetor claude marketplace rm <name> (--task <id> | --harness <id>) [--yes]

  Remove a marketplace. Claude Code uninstalls the plugins installed from it,
  here and for other repositories, with their saved options, secrets and data:
  they are listed and asked about first (also when the list could not be
  read); --yes does not ask. One nothing was installed from goes without a
  question.`,

  "claude marketplace update": `usage: agetor claude marketplace update <name> (--task <id> | --harness <id>)

  Read a marketplace's list of plugins again.`,

  "claude skills": `usage: agetor claude skills <ls | reload | set | create | import> … (--task <id> | --harness <id>)

  ls                      list the skills, with state and folder
  reload                  read the skill folders again
  set <name> <state>      on, off, user-invocable-only or name-only
  create <name> -         write a new one, its text from stdin
  import <source>         copy them from a folder or a git address`,

  "claude skills ls": `usage: agetor claude skills ls (--task <id> | --harness <id>)

  List the skills with their state, source and the tokens each adds to a
  conversation.`,

  "claude skills reload": `usage: agetor claude skills reload (--task <id> | --harness <id>)

  Have the running sessions read the skill folders again.`,

  "claude skills set": `usage: agetor claude skills set <name> <on|off|user-invocable-only|name-only> (--task <id> | --harness <id>) [--scope user|local|project]

  Say when Claude may use a skill. user-invocable-only: only when you type its
  command. name-only: Claude sees the name without the description. Without
  --scope the change goes where the state is set now.`,

  "claude skills create": `usage: agetor claude skills create <name> --description <text> - (--task <id> | --harness <id>) [--scope user|project]

  Create a skill with the text on stdin.`,

  "claude skills import": `usage: agetor claude skills import <folder|git address> (--task <id> | --harness <id>) [--scope user|project] [--only <name>]… [--show-text] [--yes]

  Show the skills and every file found there, marking the ones that can run,
  what the header of each skill turns on (such as hooks, or tools it may use
  without asking) and the folders left out with the reason, and ask. What is imported is
  exactly what was shown. --only <name> (repeatable) imports only those skills;
  a name the source does not have is refused before anything is imported.
  --show-text prints each SKILL.md whole.`,

  "claude permissions": `usage: agetor claude permissions <ls | add | rm | add-dir | rm-dir> … (--task <id> | --harness <id>)

  ls                            list the rules and the extra folders
  add <allow|ask|deny> <rule>   add a rule
  rm <allow|ask|deny> <rule>    remove one
  add-dir <folder>              let Claude work in another folder too
  rm-dir <folder>               take that back`,

  "claude permissions ls": `usage: agetor claude permissions ls (--task <id> | --harness <id>)

  List the permission rules and extra folders with the file each is in.`,

  "claude permissions add": `usage: agetor claude permissions add <allow|ask|deny> <rule> (--task <id> | --harness <id>) [--scope user|local|project]

  Add a permission rule, as Claude Code writes it: 'Bash(git status)', 'WebFetch'.`,

  "claude permissions rm": `usage: agetor claude permissions rm <allow|ask|deny> <rule> (--task <id> | --harness <id>) [--scope user|local|project|local-worktree | --own]

  Remove a permission rule. --scope is needed only when several files have it;
  local-worktree is the settings.local.json of the task's own worktree. --own
  picks the rule that is this account's own, not its stack's.`,

  "claude permissions add-dir": `usage: agetor claude permissions add-dir <folder> (--task <id> | --harness <id>) [--scope user|local|project]

  Let Claude work in a folder outside the repository too.`,

  "claude permissions rm-dir": `usage: agetor claude permissions rm-dir <folder> (--task <id> | --harness <id>) [--scope user|local|project|local-worktree | --own]

  Remove an extra folder. --scope is needed only when several files have it;
  --own picks the folder that is this account's own, not its stack's.`,

  "claude hooks": `usage: agetor claude hooks <ls | add | edit | rm> … (--task <id> | --harness <id>)

  ls            list the hooks, with the id the other verbs take
  add -         add one from JSON on stdin
  edit <id> -   replace one
  rm <id>       remove one`,

  "claude hooks ls": `usage: agetor claude hooks ls (--task <id> | --harness <id>)

  List the hooks with their ids. A plugin's hooks can only be read. When hooks
  are switched off, says how many of your organization's still run.`,

  "claude hooks add": `usage: agetor claude hooks add - (--task <id> | --harness <id>) [--scope user|local|project] [--yes]

  Add a hook, read from stdin. Shows the whole hook and asks:
    {"event": "PostToolUse", "matcher": "Edit",
     "config": {"type": "command", "command": "…"}}`,

  "claude hooks edit": `usage: agetor claude hooks edit <id> - (--task <id> | --harness <id>) [--yes]

  Replace a hook with the one on stdin, in the same form 'hooks add' takes. Shows
  both and asks. A value left as ••• keeps what is stored there; a header or
  other key left out is removed, and a kept value that would go to another address
  or program is said before the question. A hook's id changes with the hook.`,

  "claude hooks rm": `usage: agetor claude hooks rm <id> (--task <id> | --harness <id>)

  Remove a hook. 'agetor claude undo' brings it back.`,

  "claude status": `usage: agetor claude status (--task <id> | --harness <id>)

  Show the account, the Claude Code version and the stack it is in and, with
  --task, what needs attention in the task.`,

  "claude login": `usage: agetor claude login (--task <id> | --harness <id>) [--code - | --no-wait]

  Sign a Claude account in: prints the address to open and waits for the
  sign-in. Ctrl+C or --no-wait leaves it open. --code - passes the code the page
  shows on another device, from stdin. An address with a user name or a
  password in it, or that is no web address, is not printed; when neither
  address is printed, the command exits 1 without waiting (not with --json,
  which prints the addresses as Claude gave them).`,

  "claude reload": `usage: agetor claude reload (--task <id> | --harness <id>)

  Have the running session load plugins, skills and MCP servers again.`,

  "claude apply": `usage: agetor claude apply --task <id> [--next-session]

  Take the changes that wait in the task's session. This can change the tools of
  a conversation, whose next message then reads all of it again at full price;
  --next-session leaves this session as it is.`,

  "claude restart": `usage: agetor claude restart --task <id>

  End the task's Claude process and its background commands, so that the next
  message starts with every change. The conversation goes on. Refused while
  Claude is working.`,

  "claude undo": `usage: agetor claude undo <backup-id> (--task <id> | --harness <id>)

  Put a settings file back as it was before a change. The id is printed with the
  change. Refused when the file changed again since.`,

  "claude asks": `usage: agetor claude asks --task <id>

  List what MCP servers ask in the task's session, with the fields of a form.`,

  "claude answer": `usage: agetor claude answer <id> (--accept [-] | --decline | --cancel) --task <id>

  Answer a request of an MCP server. The fields of a form are a JSON object on
  stdin: --accept -`,

  daemon: `usage: agetor daemon <status | start | stop [--stop-tasks] | background [status | off]>

  Control the headless core (used when the desktop app isn't open).

  status            Print the core that owns the API port, plus the "Keep Agetor
                    running in the background" state.
  start             Start a core; brings back a stopped background core.
  stop              Stop the core. A background core starts again at next login.
                    Running tasks keep working in their agent hosts (the next
                    core picks them up); add --stop-tasks to stop them too.
  background status Print the background state (works with no core running).
  background off    Turn off "Keep Agetor running in the background". Only the
                    Agetor app can turn it on.`,

  remote: COMPANION_ENABLED
    ? `usage: agetor remote [status | off | devices | revoke <device> | revoke-all --yes | log [--limit N]]

  Remote access for the Agetor Companion app. status prints the switch, the
  relay, the paired phones and any warning; off turns it off. devices lists the
  paired phones (and any row that is not trusted, with why); revoke <device>
  (an id prefix of 4+ characters, or an exact name) ends one phone's access
  within a second; revoke-all --yes revokes every phone and replaces this computer's
  key, so each phone must pair again; log prints the hash-chained audit log,
  newest first.

  There is no \`on\` and no \`pair\`: only the Agetor app can turn remote access
  on (Agetor › Remote Access…) and pair a phone (Agetor › Pair a Phone…).`
    : `usage: agetor remote [status | off]

  Remote access (preview). status prints on or off; off turns it off. Only the
  Agetor app (Agetor › Remote Access…) can turn it on.`,

  info: `usage: agetor info

  Print the connected core's version.`,

  config: `usage: agetor config [<key> [value…]]

  View or set cross-session preferences stored in the core (the same store the
  app's settings use). No args lists all; one arg gets; key + value sets.
  Common keys: defaultHarness, lastModel:<kind>, lastMode:<kind>, lastEffort:<kind>,
  fxAutoResume (on|off — default on), fxAutoResumeDelaySec (10..3600, default 120),
  archivedHistoryRetentionDays (off, or 1..3650 days — default 30): archived
  tasks older than that have their large tool_result payloads trimmed to 4 KB
  by a background pass ('agetor compact' then returns the freed space to disk).
  0, false, no, none and disabled also mean off; any other value is refused.`,

  sessions: `usage: agetor sessions [ls | import [id…]] [--kind claude|opencode] [--harness <id>]
                       [--project <id|name>] [--dry-run] [--yes]

  List Claude Code and OpenCode sessions started outside Agetor, or import
  them as tasks. With no subcommand, lists. --kind limits both to one kind.
  import routes each id by its shape: an OpenCode id (ses_…) goes to the
  OpenCode import, any other id to the Claude import; with no ids it imports
  every importable session (of --kind, when given). --harness <id> imports
  OpenCode sessions under that OpenCode harness instead of the one that
  listed them. The tasks go to the project that has a session's folder, else to
  Earlier tasks; --project names another, which gets the folder too. import
  asks in a terminal; --yes skips the question and is
  required when not in a terminal. --dry-run prints the rows and imports
  nothing. A folder whose path is too long to import prints
  "${"Folder path is too long to import yet"}" and is not imported.`,

  compact: `usage: agetor compact [--yes|-y] [--json]

  Compact the core's SQLite database (VACUUM) to give freed pages back to the
  disk — the CLI view of Settings → General → "Compact database". It rewrites
  the whole file on the core's main thread, so Agetor does not respond while it
  runs (roughly 7.5 s per GB). Prints the size on disk, what is reclaimable,
  the estimate and the running-task count first; refused (exit 1) while any
  task has a run in flight.
    --yes, -y  compact without asking (required when not in a terminal)
    --json     machine-readable; never prompts. Without --yes it only reports
               { stats } and compacts nothing; with --yes it prints
               { stats, result }, or the refusal body on a 409`,
};

const ALIASES: Record<string, string> = {
  mv: "move",
  msg: "send",
  inspect: "show",
  tail: "logs",
  delete: "rm",
  harnesses: "harness",
  profiles: "profile",
  pipelines: "pipeline",
  project: "projects",
  folder: "folders",
  sent: "files",
};

/** Resolve a command alias to its canonical name (for USAGE lookup). */
export function canonical(cmd: string): string {
  return ALIASES[cmd] ?? cmd;
}

/** The Error to throw when a command is misused — the centralized `usage:`
 *  line, so the error and `--help` share one source. */
export function usageError(cmd: string): Error {
  const block = USAGE[canonical(cmd)];
  return new Error(block ? block.split("\n", 1)[0]! : `unknown command: ${cmd}`);
}

/** Parse a `--speed` value (`off | fast | ultrafast`). Anything else is a
 *  usage error naming the tiers. `--fast` / `--no-fast` are the aliases
 *  `fast` / `off`; every parser assigns in flag order, so the later of
 *  several speed flags wins. */
export function parseSpeedFlag(value: string): Speed {
  if (isSpeed(value)) return value;
  throw new Error(`'--speed' must be one of ${SPEEDS.join(", ")} (got '${escapeControlChars(value)}')`);
}

/** The one stderr line printed when a script still passes `--opencode-server`.
 *  The flag is retired: OpenCode 2 tasks run on an agetor-managed server, so
 *  the value is validated (an old script's typo still fails the same way) and
 *  then dropped. */
export const OPENCODE_SERVER_FLAG_NOTICE =
  "--opencode-server is no longer used: OpenCode 2 tasks run on an agetor-managed server";

/** Print {@link OPENCODE_SERVER_FLAG_NOTICE} (yellow, stderr). Called once per
 *  command that saw the flag. */
export function warnOpencodeServerFlagIgnored(): void {
  errln(c.yellow("! " + escapeFreeText(OPENCODE_SERVER_FLAG_NOTICE)));
}

/** Validate a retired `--opencode-server` value (`shared | standalone`) with
 *  the same validator the routes use (`parseOpencodeServerInput`) and return
 *  nothing: callers only record that the flag was given, so they can print
 *  {@link OPENCODE_SERVER_FLAG_NOTICE} once and never send the value to the
 *  core. Anything else is a usage error naming the two modes. */
export function parseOpencodeServerFlag(value: string): true {
  const parsed = parseOpencodeServerInput(value);
  if (parsed === "shared" || parsed === "standalone") return true;
  throw new Error(
    `'--opencode-server' must be one of ${OPENCODE_SERVER_MODES.join(", ")} (got '${escapeControlChars(value)}')`,
  );
}

/** Resolve the help block for `agetor <cmd> [sub [subsub]] --help` /
 *  `agetor help <cmd> [sub [subsub]]`: a third-level block when one exists
 *  (`harness stack create`), else the subcommand block, else the command
 *  block, else undefined (the caller falls back to the global index). */
export function helpFor(
  cmd: string | undefined,
  sub: string | undefined,
  subsub?: string | undefined,
): string | undefined {
  if (!cmd) return undefined;
  const name = canonical(cmd);
  // Most specific block first: `harness stack create` → `harness stack` →
  // `harness`. A third word that names no block (a positional argument such
  // as `harness add <id>`) falls back to the two-word block.
  return (sub && subsub ? USAGE[`${name} ${sub} ${subsub}`] : undefined)
    ?? (sub ? USAGE[`${name} ${sub}`] : undefined)
    ?? USAGE[name];
}
