#!/usr/bin/env bun
import pkg from "../../package.json" with { type: "json" };
import { setPlain, c, out, errln, printJson, isTTY } from "./output.ts";
import { getClient, ensureOpts, type Flags } from "./context.ts";
import { ensureCore } from "./daemon/supervisor.ts";
import { AgetorClient } from "./api-client.ts";
import { cmdDaemon } from "./commands/daemon.ts";
import { COMPANION_ENABLED } from "../shared/build-flags.ts";
import { cmdRemote } from "./commands/remote.ts";
import { cmdLs } from "./commands/ls.ts";
import { cmdShow } from "./commands/show.ts";
import { cmdStart, cmdSend, cmdCancel, cmdRm } from "./commands/lifecycle.ts";
import { cmdAdd } from "./commands/add.ts";
import { cmdAnswer } from "./commands/answer.ts";
import { cmdResume } from "./commands/resume.ts";
import { cmdLogs } from "./commands/logs.ts";
import { cmdFiles } from "./commands/files.ts";
import { cmdEdit, cmdMove, cmdArchive, cmdUnarchive } from "./commands/manage.ts";
import { cmdDiff } from "./commands/diff.ts";
import { cmdHarness } from "./commands/harness.ts";
import { cmdClaudeExt } from "./commands/claude-ext.ts";
import { cmdSwitchAccount } from "./commands/switch-account.ts";
import { cmdAgentProfile } from "./commands/agent-profile.ts";
import { cmdPipeline } from "./commands/pipeline.ts";
import { cmdExport, cmdImport, printableLines } from "./commands/bundle.ts";
import { cmdFolders } from "./commands/folders.ts";
import { cmdProjects } from "./commands/projects.ts";
import { cmdClone } from "./commands/clone.ts";
import { cmdSessions } from "./commands/sessions.ts";
import { cmdCommit } from "./commands/commit.ts";
import { cmdConfig } from "./commands/config.ts";
import { cmdCompact } from "./commands/compact.ts";
import { cmdShell } from "./commands/shell.ts";
import { cmdCommands } from "./commands/discovery.ts";
import { helpFor } from "./usage.ts";
import { AGENT_HOST_SUBCOMMAND } from "../bun/host/entry.ts";

const HELP = `agetor — drive Agetor from the terminal

Usage: agetor [command] [options]

Commands:
  (no command)        open the live dashboard
  add                 create a task (guided wizard, or --title/--prompt)
  ls [filters]        list tasks (--column/--agent/--type/--repo/--search/--archived/--all)
  ps                  list running / blocked tasks
  show <id>           task details, runs, pending interactions
  edit <id> [flags]   change title/prompt/agent/workdir/model/mode/effort/type/column, remove a repository
  move <id> <column>  move a task between columns (mark done = move <id> done)
  start <id>          run a not-yet-run task
  send <id> <msg…>    message a task (--ref <path> attaches files/images)
  commit <id>         ask the agent to commit all changes & push the branch
  answer <id>         answer a task that needs input (interactive)
  resume <id> [--cancel]  resume an fx response paused by a Gateway rate limit (--cancel: call off a pending auto-resume)
  commands <id>       list the agent's slash commands + extensions for the workdir
  logs <id>           stream a task's live conversation (--no-follow, --notify, --rebuild)
  files <id>          list files the agent sent you (SendUserFile)
  diff <id>           show the task's git diff
  shell <id>          open a shell in the task's worktree (--print for the path)
  cancel <id>         stop the active run
  archive <id>        archive a done task and remove its worktree (--discard-changes
                      if it has uncommitted changes; unarchive <id> to restore)
  rm <id> [--yes]     delete a task (worktree + branch)
  info                show the connected core's version
  daemon <sub>        start | stop | status | background of the Agetor core
                      (background status|off: keep Agetor running in the background)
  remote <sub>        ${COMPANION_ENABLED ? "status | off | devices | revoke <device> | revoke-all --yes | log [--limit N]\n                      (remote access for the Companion app; only the app turns it on or pairs a phone)" : "status | off — remote access (preview; only the app turns it on)"}
  switch-account <id> [--cancel]  move a stacked task to its next account (a live run: at the end of the turn)
  harness <sub>       list | add | edit | enable | disable | rm | stack | cooldown | restore | shell agent harnesses
                      (stack: an ordered same-kind account train with failover;
                      cooldown clear <id>; restore <id> puts a mirrored account back)
  claude <sub>        mcp | plugin | marketplace | skills | permissions | hooks | status | login |
                      reload | apply | restart | undo | asks | answer: Claude's extensions and
                      settings, for a task (--task <id>) or an account (--harness <id>)
  profile <sub>       list | show | add | edit | duplicate | rm | export | import reusable agent profiles
  pipeline <sub>      list | show | rm | export | import pipelines; retry [--from] |
                      advance | restart | status control a pipeline task's run
  export [selectors]  write Agents and/or Pipelines to a portable JSON bundle
                      (--profile <ref>… --pipeline <ref>… | --all; --out <file>)
  import <file|->     import a bundle (or a legacy pipeline file) — --dry-run
                      previews; --harness-map / --name / --enable-harnesses;
                      asks before importing in a terminal (--yes skips)
  clone <url>         clone a repository as a new project (--provider, --dest, --no-eli5)
  sessions [ls|import]  list or import Claude Code or OpenCode sessions started outside Agetor
  projects <sub>      list | show | say | chat | add | edit | archive | unarchive | rm projects
  folders <sub>       list | add | rm | branches (the folders Agetor knows)
  config [k] [v]      view / set core preferences (defaultHarness, last model…)
  compact [--yes]     VACUUM the database to reclaim disk (blocks the core while it runs)
  help                show this help

Global options:
  --json              machine-readable JSON output
  --plain             disable color / animation
  --no-daemon         fail instead of auto-starting a background core
  --data-dir <dir>    target a specific AGETOR_DATA_DIR
  --port <n>          port for a freshly-spawned daemon
  -h, --help          show help
  -V, --version       print version
`;

interface Parsed {
  flags: Flags;
  cmd?: string;
  args: string[];
  help: boolean;
  version: boolean;
}

function parseArgs(argv: string[]): Parsed {
  const flags: Flags = { json: false, plain: false, noDaemon: false };
  const positionals: string[] = [];
  let help = false;
  let version = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    // `agetor claude` takes names from repositories, after a `--` when one looks like a flag: `--json` is a name there.
    if (a === "--" && positionals[0] === "claude") {
      positionals.push(...argv.slice(i));
      break;
    }
    switch (a) {
      case "--json": flags.json = true; break;
      case "--plain": flags.plain = true; break;
      case "--no-daemon": flags.noDaemon = true; break;
      case "--data-dir": flags.dataDir = argv[++i]; break;
      case "--port": flags.port = Number(argv[++i]); break;
      case "-h": case "--help": help = true; break;
      case "-V": case "--version": version = true; break;
      default: positionals.push(a);
    }
  }
  return { flags, cmd: positionals[0], args: positionals.slice(1), help, version };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  // Hidden internal subcommand: boot the headless daemon in-process. Lazily
  // imported so every client command stays free of the server stack / sqlite.
  if (argv[0] === "__daemon") {
    const { runDaemon } = await import("../bun/headless.ts");
    await runDaemon();
    return;
  }

  // Hidden internal subcommand: this binary serves as an agent host (a small detached process per
  // agent, docs/plans/agent-host-claude-sdk.md). The compiled `agetor` re-runs itself with this
  // argument, `--data-dir <dir> --id <host id>`, so a machine with no app has a host to start.
  // It parses its own arguments (parseArgs below would take `--data-dir` as the CLI's), is not in
  // the help text, and imports the host's files only here so every other command stays free of them.
  if (argv[0] === AGENT_HOST_SUBCOMMAND) {
    const { hostMain } = await import("../bun/host/main.ts");
    process.exit(await hostMain(argv.slice(1)));
  }

  const { flags, cmd, args, help, version } = parseArgs(argv);
  if (flags.plain || flags.json) setPlain(true);

  if (version) return out(pkg.version);
  // `agetor help [cmd [sub [subsub]]]` and `agetor <cmd> [sub [subsub]] --help`
  // both resolve to the most specific block (`harness stack create`); bare
  // `help`/`--help` falls back to the index.
  if (cmd === "help") return out(helpFor(args[0], args[1], args[2]) ?? HELP);
  if (help) return out(helpFor(cmd, args[0], args[1]) ?? HELP);

  switch (cmd) {
    case undefined: {
      if (!isTTY || flags.json) {
        out(c.dim("the dashboard needs an interactive terminal — try `agetor ls` or `agetor --help`"));
        return;
      }
      const core = await ensureCore(ensureOpts(flags));
      const client = new AgetorClient(core);
      // Lazy import so Ink only loads for the dashboard, never for one-shot cmds.
      const { runDashboard } = await import("./tui/render.tsx");
      await runDashboard(client, core, flags.dataDir);
      return;
    }
    case "ls":
      return cmdLs(args, flags);
    case "ps":
      return cmdLs(args, flags, { onlyRunning: true });
    case "daemon":
      return cmdDaemon(args, flags);
    case "remote":
      return cmdRemote(args, flags);
    case "add":
      return cmdAdd(args, flags);
    case "show":
    case "inspect":
      return cmdShow(args, flags);
    case "start":
      return cmdStart(args, flags);
    case "send":
    case "msg":
      return cmdSend(args, flags);
    case "commit":
      return cmdCommit(args, flags);
    case "answer":
      return cmdAnswer(args, flags);
    case "resume":
      return cmdResume(args, flags);
    case "commands":
      return cmdCommands(args, flags);
    case "logs":
    case "tail":
      return cmdLogs(args, flags);
    case "files":
    case "sent":
      return cmdFiles(args, flags);
    case "cancel":
      return cmdCancel(args, flags);
    case "rm":
    case "delete":
      return cmdRm(args, flags);
    case "edit":
      return cmdEdit(args, flags);
    case "move":
    case "mv":
      return cmdMove(args, flags);
    case "archive":
      return cmdArchive(args, flags);
    case "unarchive":
      return cmdUnarchive(args, flags);
    case "diff":
      return cmdDiff(args, flags);
    case "shell":
      return cmdShell(args, flags);
    case "switch-account":
      return cmdSwitchAccount(args, flags);
    case "harness":
    case "harnesses":
      return cmdHarness(args, flags);
    case "claude":
      return cmdClaudeExt(args, flags);
    case "profile":
    case "profiles":
      return cmdAgentProfile(args, flags);
    case "pipeline":
    case "pipelines":
      return cmdPipeline(args, flags);
    case "export":
      return cmdExport(args, flags);
    case "import":
      return cmdImport(args, flags);
    case "projects":
    case "project":
      return cmdProjects(args, flags);
    case "folders":
    case "folder":
      return cmdFolders(args, flags);
    case "clone":
      return cmdClone(args, flags);
    case "sessions":
      return cmdSessions(args, flags);
    case "config":
      return cmdConfig(args, flags);
    case "compact":
      return cmdCompact(args, flags);
    case "info": {
      const client = await getClient(flags);
      const meta = await client.info();
      return flags.json ? printJson(meta) : out(`agetor core v${meta.version}`);
    }
    default:
      errln(c.red(`unknown command: ${cmd}`));
      errln("run `agetor --help` for usage");
      process.exitCode = 1;
  }
}

main().catch((e) => {
  // An error can quote a server message, which can quote a stored name —
  // escape it so a name holding an ESC can't drive the terminal.
  errln(c.red(`error: ${printableLines(String(e?.message ?? e)).join("\n")}`));
  process.exit(1);
});
