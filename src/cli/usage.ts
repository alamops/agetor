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
  stops via 'cancel'.`,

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
  options, a tmux prompt or a permission request.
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
  A question that takes typed text has a '✎ Other' row.`,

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
  On a pipeline task, stops every currently-active step execution instead.`,

  attach: `usage: agetor attach <task-id>

  Attach your terminal to the task's live tmux session. claude-code keeps one
  for the whole task; for the one-shot kinds — codex, gemini, copilot and an
  OpenCode 1.x turn — it exists only while a turn is in flight. fx, cursor,
  antigravity (all ACP child processes) and an OpenCode 2.x turn (it runs on
  the agetor-managed OpenCode server) have none. Detach with Ctrl-b d.`,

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

  projects: `usage: agetor projects <ls | add <path> [--name <n>] | rm <path> | branches <path>>

  Manage the registered project folders shown in the new-task picker.`,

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
  Agent Arena skipping the account.`,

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

  export: `usage: agetor export [--profile <ref>]… [--pipeline <ref>]… [--all] [--out <file|->] [--force]

  Write Agents (agent profiles) and/or Pipelines to one portable JSON bundle
  ("agetor-bundle", version 1). A Pipeline brings every Agent its steps use.
  Each Agent records its harness id and the harness kind it wraps, so an
  import on a machine without that account falls back to the built-in
  harness of the same kind.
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
  "Name (imported)". An Agent whose harness isn't on this machine binds to
  the built-in harness of the same kind, with a warning.
    --dry-run              show what would be created, renamed and bound
    --harness-map <a>=<b>  bind Agents on file harness <a> to local harness <b>
                           (repeatable; required for a harness kind this
                           version doesn't know)
    --name <n>             name for the file's only Pipeline (or its only
                           Agent when it has no Pipelines) — must be free
    --enable-harnesses     enable a disabled harness the Agents land on
    --yes, -y              import without asking (scripts, stdin and --json
                           never ask)`,

  "profile export": `usage: agetor profile export <ref> [--out <file|->] [--force]

  Export one Agent as a bundle — same format and flags as 'agetor export --profile <ref>'.`,

  "profile import": `usage: agetor profile import <file|-> [--dry-run] [--harness-map <fileId>=<localId>]… [--name <n>] [--enable-harnesses] [--yes]

  Import a bundle — same as 'agetor import' (see 'agetor import --help').`,

  // Subcommand-keyed blocks ("<cmd> <sub>") back both `agetor <cmd> <sub> --help`
  // and that subcommand's bad-argument error. Trivial subcommands (harness
  // enable/disable/rm, projects rm/branches) fall back to the command block.
  "projects add": `usage: agetor projects add <path> [--name <name>]

  Register a project folder (shown in the new-task workdir picker).`,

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
  commands (Codex: notify); plugins and MCP servers are still mirrored.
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
  status line and helper commands (Codex: notify); plugins and MCP servers are
  still mirrored.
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
  retry, manual, scheduled, unavailable, resumed after restart, blocked), each
  with its task. When more remain, the last line gives the --before cursor.
  --json prints the page { events, nextCursor }.`,

  "harness stack rm": `usage: agetor harness stack rm <stack>

  Remove a stack. The accounts themselves are kept; the stack's account-switch
  history is deleted too.`,

  "profile add": `usage: agetor profile add <name> --harness <id> --model <id> [--effort <id>] [--mode <id>] [--speed off|fast|ultrafast] [--max-mode|--no-max-mode] [--instructions <text> | --instructions-file <path|-> ] [--skill <name> …]

  Create a reusable agent profile. --harness and --model are required.
  --instructions-file - reads instructions from stdin. --skill is repeatable.
  --fast is the same as --speed fast and --no-fast as --speed off; when
  several speed flags are given, the later one wins.`,

  "profile edit": `usage: agetor profile edit <ref> [--name <new>] [--harness <id>] [--model <id>] [--effort <id>] [--mode <id>] [--speed off|fast|ultrafast] [--max-mode|--no-max-mode] [--instructions <text> | --instructions-file <path|-> ] [--skill <name> …] [--clear-skills]   (at least one flag)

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

  pipeline: `usage: agetor pipeline <ls | show <ref> | rm <ref> | export <ref> [--out <file|->] [--force] | import <file|-> […] | retry <task> [--from <task>] | advance <task> [--next <step>… | --finish] [--from <task>] | review <task> (--accept | --return --comment <text>) [--comment <text>] [--next <step>…] [--step <step>] [--mode fresh|resume] | restart <task> [--from <step|agent>] [--note <text>] | spawn [<task>] --pipeline <ref> [--fresh [--repo <repo>]] [--note <text>] [--no-start] | status <task>>

  Manage pipelines — named graphs of agent-profile-bound steps launched as
  one board task (built in the app's Pipelines editor; the CLI moves them
  around) — and control a pipeline TASK's run.
    ls / show / rm / export / import   take a pipeline <ref> (id, or its
                                        unique case-insensitive name)
    retry / advance / review / restart / status take a pipeline TASK <ref>
                                        (id or short-id prefix, like every
                                        other task-targeting command; a
                                        hidden step or helper task's id is refused —
                                        target its pipeline task instead)
    review decides a pending human gate (accept, or return to the previous
                                        step with a required comment).
    spawn starts a separate pipeline from a pipeline task's run (or from
                                        the workspace you're in).
  Launch a pipeline with 'agetor add --pipeline <id|name>'.`,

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
  choices (required when the gate is 'choose' with more than one edge; not
  valid on a single-edge or 'all' gate). --step names the gate when several
  are pending. 'agetor pipeline status <task-id>' lists pending gates.`,

  "pipeline restart": `usage: agetor pipeline restart <task-id> [--from <step|agent>] [--note <text>]

  Restart the pipeline run, discarding current progress (files in the
  worktree stay). By default the run begins at the start step; --from begins
  it at another agent step, named by step id, step name, or the name of the
  agent that runs it. --note reaches that first step as human review
  feedback. A running pipeline must be stopped first.`,

  "pipeline spawn": `usage: agetor pipeline spawn [<task-id>] --pipeline <id|name> [--fresh [--repo <name|path>]] [--note <text>] [--no-start]

  Start a separate pipeline from an existing pipeline run: a new pipeline
  task whose goal is the source task's goal plus --note. <task-id> may be the
  pipeline task or one of its step tasks; omitted, it is the pipeline task
  whose workspace holds the current directory, so an agent step can run this
  from its own shell. By default the new run works in the source run's
  workspace, on the files its steps left there (it can't start while the
  source is running; use --no-start or --fresh). --fresh gives it its own new
  worktree instead; --repo picks one of a multi-repository task's
  repositories. --no-start leaves it in the backlog.`,

  "pipeline status": `usage: agetor pipeline status <task-id>

  Print the pipeline task's run status, blocked entries, pending human
  reviews (gates), active step executions, and full step history. Decide a
  pending gate with 'agetor pipeline review <task-id>'.`,

  daemon: `usage: agetor daemon <status | start | stop | background [status | off]>

  Control the headless core (used when the desktop app isn't open).

  status            Print the core that owns the API port, plus the "Keep Agent Arena
                    running in the background" state.
  start             Start a core; brings back a stopped background core.
  stop              Stop the core. A background core starts again at next login.
  background status Print the background state (works with no core running).
  background off    Turn off "Keep Agent Arena running in the background". Only the
                    Agent Arena app can turn it on.`,

  remote: COMPANION_ENABLED
    ? `usage: agetor remote [status | off | devices | revoke <device> | revoke-all --yes | log [--limit N]]

  Remote access for the Agetor Companion app. status prints the switch, the
  relay, the paired phones and any warning; off turns it off. devices lists the
  paired phones (and any row that is not trusted, with why); revoke <device>
  (an id prefix of 4+ characters, or an exact name) ends one phone's access
  within a second; revoke-all --yes revokes every phone and replaces this Mac's
  key, so each phone must pair again; log prints the hash-chained audit log,
  newest first.

  There is no \`on\` and no \`pair\`: only the Agent Arena app can turn remote access
  on (Agent Arena › Remote Access…) and pair a phone (Agent Arena › Pair a Phone…).`
    : `usage: agetor remote [status | off]

  Remote access (preview). status prints on or off; off turns it off. Only the
  Agent Arena app (Agent Arena › Remote Access…) can turn it on.`,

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

  sessions: `usage: agetor sessions [ls | import [id…]] [--kind claude|opencode] [--harness <id>] [--dry-run] [--yes]

  List Claude Code and OpenCode sessions started outside Agent Arena, or import
  them as tasks. With no subcommand, lists. --kind limits both to one kind.
  import routes each id by its shape: an OpenCode id (ses_…) goes to the
  OpenCode import, any other id to the Claude import; with no ids it imports
  every importable session (of --kind, when given). --harness <id> imports
  OpenCode sessions under that OpenCode harness instead of the one that
  listed them. import asks in a terminal; --yes skips the question and is
  required when not in a terminal. --dry-run prints the rows and imports
  nothing. A folder whose path is too long to import prints
  "${"Folder path is too long to import yet"}" and is not imported.`,

  compact: `usage: agetor compact [--yes|-y] [--json]

  Compact the core's SQLite database (VACUUM) to give freed pages back to the
  disk — the CLI view of Settings → General → "Compact database". It rewrites
  the whole file on the core's main thread, so Agent Arena does not respond while it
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
