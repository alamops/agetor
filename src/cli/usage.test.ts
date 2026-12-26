import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MIRROR_MODE_COPY } from "../mainview/lib/stack-editor.ts";
import { CLAUDE_EXT_VERBS } from "./commands/claude-ext.ts";
import { USAGE, canonical, usageError, helpFor, parseSpeedFlag } from "./usage.ts";

const COMMANDS = [
  "add", "ls", "ps", "show", "start", "send", "commit", "answer", "commands", "logs",
  "files", "cancel", "shell", "edit", "move", "archive", "unarchive", "diff", "rm",
  "projects", "folders", "harness", "profile", "pipeline", "export", "import", "claude", "daemon", "info", "config",
];

test("every dispatched command has a USAGE block whose first line is its usage line", () => {
  for (const cmd of COMMANDS) {
    const block = USAGE[cmd];
    expect(block, cmd).toBeDefined();
    expect(block!.split("\n", 1)[0]!.startsWith(`usage: agetor ${cmd}`), cmd).toBe(true);
  }
});

test("canonical resolves aliases and passes real names through", () => {
  expect(canonical("mv")).toBe("move");
  expect(canonical("msg")).toBe("send");
  expect(canonical("inspect")).toBe("show");
  expect(canonical("tail")).toBe("logs");
  expect(canonical("delete")).toBe("rm");
  expect(canonical("harnesses")).toBe("harness");
  expect(canonical("profiles")).toBe("profile");
  expect(canonical("project")).toBe("projects");
  expect(canonical("folder")).toBe("folders");
  expect(canonical("sent")).toBe("files");
  expect(canonical("commit")).toBe("commit");
});

// docs/plans/task-details-agent-row.md D4: the CLI's `agent`/`agents`
// subcommand spelling was retired in favor of `profile`/`profiles` — `agent`
// in the CLI means the harness (`--agent <harness id>`), never the agent
// profile subcommand. `agent`/`agents` must resolve to nothing (index.ts's
// dispatcher then falls through to "unknown command"), while `profile` and
// its `profiles` alias are real.
test("the retired 'agent'/'agents' profile-subcommand spelling has no USAGE block; 'profile'/'profiles' replaces it", () => {
  expect(USAGE["agent"]).toBeUndefined();
  expect(USAGE["agents"]).toBeUndefined();
  expect(canonical("agent")).toBe("agent"); // not an alias — passes through unresolved
  expect(USAGE[canonical("agent")]).toBeUndefined();
  expect(USAGE["profile"]).toBeDefined();
  expect(canonical("profiles")).toBe("profile");
  expect(USAGE["profile"]!.split("\n", 1)[0]).toBe(
    "usage: agetor profile <ls | show <ref> | add <name> … | edit <ref> … | duplicate <ref> [--name <name>] [--with-tasks] | rm <ref> | export <ref> [--out <file|->] [--force] | import <file|-> […]>",
  );
});

test("usageError throws only the concise first line, resolving aliases", () => {
  const e = usageError("commit");
  expect(e.message).toBe("usage: agetor commit <task-id>");
  expect(e.message.includes("\n")).toBe(false);
  expect(usageError("mv").message.startsWith("usage: agetor move")).toBe(true);
  expect(usageError("harness add").message).toBe(USAGE["harness add"]!.split("\n", 1)[0]!);
  expect(usageError("frobnicate").message).toContain("unknown command");
});

test("helpFor resolves command, subcommand, alias, and falls back", () => {
  expect(helpFor("edit", undefined)).toBe(USAGE["edit"]);
  expect(helpFor("mv", undefined)).toBe(USAGE["move"]); // alias
  expect(helpFor("harness", "add")).toBe(USAGE["harness add"]); // subcommand
  expect(helpFor("harness", "rm")).toBe(USAGE["harness"]); // unknown sub → command block
  expect(helpFor("harness", "stack")).toBe(USAGE["harness stack"]); // R7-S4
  expect(helpFor("projects", "add")).toBe(USAGE["projects add"]);
  expect(helpFor("folders", "add")).toBe(USAGE["folders add"]);
  expect(helpFor(undefined, undefined)).toBeUndefined();
  expect(helpFor("frobnicate", undefined)).toBeUndefined();
});

test("harness stack: the command index and every subcommand expose a usage line (R7-S4)", () => {
  // 'stack' used to be executable but absent from help, and its bad-argument
  // errors fell back to "unknown command" because they passed a whole usage
  // string instead of a USAGE key.
  expect(USAGE["harness"]!.split("\n", 1)[0]).toContain("stack <sub>");
  expect(USAGE["harness"]!.split("\n", 1)[0]).toContain("shell <id>");
  for (const sub of ["create", "show", "edit", "rm"]) {
    const key = `harness stack ${sub}`;
    expect(USAGE[key]).toBeDefined();
    expect(USAGE[key]!.split("\n", 1)[0]!.startsWith(`usage: agetor ${key}`)).toBe(true);
    expect(usageError(key).message).toBe(USAGE[key]!.split("\n", 1)[0]!);
  }
});

// T7 (CLI parity for pipelines, docs/plans/pipelines.md §3/D14): 'pipeline' /
// 'pipelines' mirror 'profile' / 'profiles''s alias + subcommand-block shape.
test("pipeline: 'pipelines' aliases to 'pipeline', with export/import subcommand blocks", () => {
  expect(canonical("pipelines")).toBe("pipeline");
  expect(USAGE["pipeline"]).toBeDefined();
  expect(USAGE["pipeline"]!.split("\n", 1)[0]).toBe(
    "usage: agetor pipeline <ls | show <ref> | edit <ref> --purpose <text> | rm <ref> | export <ref> [--out <file|->] [--force] | import <file|-> […] | retry <task> [--from <task>] | advance <task> [--next <step>… | --finish] [--from <task>] | review <task> (--accept | --return --comment <text>) [--comment <text>] [--next <step>…] [--step <step>] [--mode fresh|resume] | restart <task> | status <task>>",
  );
  expect(helpFor("pipelines", "export")).toBe(USAGE["pipeline export"]);
  expect(helpFor("pipeline", "import")).toBe(USAGE["pipeline import"]);
  expect(helpFor("pipeline", "rm")).toBe(USAGE["pipeline"]); // unknown sub → command block
  expect(usageError("pipeline").message).toBe(USAGE["pipeline"]!.split("\n", 1)[0]!);
});

// m7 review fix: retry/advance/restart/status are task-scoped subcommands
// (control a pipeline TASK's run), distinct from the pipeline-template
// subcommands above — each gets its own USAGE block, same shape as
// "pipeline export"/"pipeline import".
test("pipeline: retry/advance/review/restart/status each have their own subcommand block", () => {
  for (const sub of ["retry", "advance", "review", "restart", "status"]) {
    const block = USAGE[`pipeline ${sub}`];
    expect(block, sub).toBeDefined();
    expect(block!.split("\n", 1)[0]!.startsWith(`usage: agetor pipeline ${sub} <task-id>`), sub).toBe(true);
    expect(helpFor("pipeline", sub)).toBe(block);
    expect(helpFor("pipelines", sub)).toBe(block); // alias resolves too
  }
});

// m7 review fix: `agetor cancel` routes a pipeline task through the pipeline
// cancel path instead of the generic "task is not running" error — pinned
// end to end in `src/cli/lifecycle.test.ts` (cmdCancel: parent →
// cancelPipeline, step/plain task → cancelRun). Documented here too.
test("cancel usage mentions pipeline-task routing", () => {
  expect(USAGE["cancel"]).toContain("pipeline task");
});

// ls/add doc lines reference the new --steps / --pipeline flags — a plain
// grep-style assertion so a future rewrite of either help block can't
// silently drop the flag's mention.
// L-CLI1/L-CLI2/L-CLI5: the retry block's usage line (what `usageError`
// prints on a bad flag) must mention --from; advance's precedence wording
// must match `resolveStepRef` (name → id → label); export documents
// `--out -`/`--force`; import documents the profile remap/warn behaviour.
test("pipeline subcommand blocks document --from, label matching, --out -/--force, and profile remapping", () => {
  expect(USAGE["pipeline retry"]!.split("\n", 1)[0]).toContain("[--from <step-task-id-or-prefix>]");
  expect(usageError("pipeline retry").message).toContain("--from");
  expect(USAGE["pipeline advance"]).toContain("step name, then step id, then an edge label");
  expect(USAGE["pipeline export"]).toContain("--force");
  expect(USAGE["pipeline export"]).toContain("'-' is stdout");
  expect(USAGE["pipeline import"]).toContain("profileName");
});

test("ls usage mentions --steps; add usage mentions --pipeline", () => {
  expect(USAGE["ls"]).toContain("--steps");
  expect(USAGE["add"]).toContain("--pipeline");
});

// docs/plans/agents-pipelines-import-export.md K15: top-level export/import
// plus the profile/pipeline shortcuts, all over the same bundle.
test("export/import: top-level blocks plus profile and pipeline shortcut blocks", () => {
  expect(USAGE["export"]!.split("\n", 1)[0]).toBe(
    "usage: agetor export [--project <ref>]… [--profile <ref>]… [--pipeline <ref>]… [--all] [--out <file|->] [--force]",
  );
  expect(USAGE["export"]).toContain("'--agent' is an alias");
  expect(USAGE["import"]!.split("\n", 1)[0]).toBe(
    "usage: agetor import <file|-> [--dry-run] [--harness-map <fileId>=<localId>]… [--name <n>] [--enable-harnesses] [--yes]",
  );
  expect(helpFor("profile", "export")).toBe(USAGE["profile export"]);
  expect(helpFor("profiles", "import")).toBe(USAGE["profile import"]);
  expect(usageError("profile export").message).toBe("usage: agetor profile export <ref> [--out <file|->] [--force]");
  expect(USAGE["pipeline import"]!.split("\n", 1)[0]).toContain("--harness-map");
  expect(USAGE["pipeline import"]!.split("\n", 1)[0]).toContain("[--yes]");
  expect(USAGE["profile import"]!.split("\n", 1)[0]).toContain("[--yes]");
  expect(USAGE["pipeline export"]).toContain("agetor bundle");
});

// docs/plans/fx-0.0.14-and-cursor-updates.md §3.1 "CLI alias": --speed on
// add / edit / profile add / profile edit, --fast and --no-fast documented as
// its aliases, and the later-flag-wins rule spelled out.
test("--speed is documented on add, edit, profile add and profile edit, with the alias and later-wins rule", () => {
  for (const cmd of ["add", "edit", "profile add", "profile edit"]) {
    const block = USAGE[cmd]!;
    expect(block, cmd).toContain("--speed");
    expect(block, cmd).toMatch(/--fast (=|is the\s+same as)\s+--speed\s+fast/);
    expect(block, cmd).toMatch(/--no-fast (=|as)\s+--speed\s+off/);
    expect(block, cmd).toMatch(/later (flag|one) wins/);
  }
  expect(USAGE["add"]).toContain("off | fast | ultrafast");
  expect(USAGE["edit"]).toContain("off | fast | ultrafast");
  expect(usageError("profile add").message).toContain("[--speed off|fast|ultrafast]");
  expect(usageError("profile edit").message).toContain("[--speed off|fast|ultrafast]");
});

test("add usage lists --speed among the flags --profile and --pipeline cannot be combined with", () => {
  expect(USAGE["add"]).toContain("--effort/\n                        --speed/--fast/--max-mode, the profile defines them");
  expect(USAGE["add"]).toContain("--agent/--model/--mode/--effort/--speed/--fast/");
});

test("parseSpeedFlag accepts the three tiers and refuses anything else with the tier list", () => {
  expect(parseSpeedFlag("off")).toBe("off");
  expect(parseSpeedFlag("fast")).toBe("fast");
  expect(parseSpeedFlag("ultrafast")).toBe("ultrafast");
  expect(() => parseSpeedFlag("Fast")).toThrow("'--speed' must be one of off, fast, ultrafast (got 'Fast')");
  expect(() => parseSpeedFlag("")).toThrow("'--speed' must be one of off, fast, ultrafast");
  // A typed value is echoed escaped, never as a raw control character.
  expect(() => parseSpeedFlag("x\u001b[31m")).toThrow("(got 'x\\u001b[31m')");
});

test("--opencode-server is gone from every help block (the flag is only accepted, with a warning)", () => {
  for (const [name, block] of Object.entries(USAGE)) {
    expect(block, name).not.toContain("opencode-server");
  }
});

test("the answer help documents --reason and --skip", () => {
  const block = USAGE.answer!;
  expect(block.split("\n", 1)[0]).toBe("usage: agetor answer <task-id> [--reason <text>] [--skip]");
  expect(block).toContain("--reason");
  expect(block).toContain("--skip");
  // an empty Reject skips the action and the agent continues (owner decision R1)
  expect(block).toContain("the action and the agent continues");
  expect(block).not.toContain("stops");
});

test("helpFor resolves a third-level block (harness stack create) and falls back level by level (review S23)", () => {
  expect(helpFor("harness", "stack", "create")).toBe(USAGE["harness stack create"]);
  expect(helpFor("harness", "stack", "edit")).toBe(USAGE["harness stack edit"]);
  expect(helpFor("harness", "stack", "show")).toBe(USAGE["harness stack show"]);
  expect(helpFor("harness", "stack", "rm")).toBe(USAGE["harness stack rm"]);
  // A third word that names no block (a positional) keeps the two-word block.
  expect(helpFor("harness", "stack", "frobnicate")).toBe(USAGE["harness stack"]);
  expect(helpFor("harness", "add", "my-id")).toBe(USAGE["harness add"]);
  expect(helpFor("harness", "rm", "my-id")).toBe(USAGE["harness"]);
});

test("safe mirror wording says exactly what is skipped and what is still mirrored (review S6)", () => {
  const sentence = "Safe skips settings hooks, permissions, status line and helper commands (Codex: notify); plugins, MCP servers and the on/off switches of skills and servers are still mirrored.";
  const flat = (key: string) => USAGE[key]!.replace(/\s+/g, " ");
  expect(MIRROR_MODE_COPY.safe).toContain(sentence);
  expect(flat("harness stack create")).toContain(sentence);
  expect(flat("harness stack edit")).toContain(sentence);
  expect(flat("harness stack create")).not.toContain("other executable sections");
});

test("`agetor harness stack create --help` prints the create block, not the parent block (review S23)", () => {
  // --help returns before any core is discovered or booted; the fresh
  // --data-dir is belt and braces so this can never reach a live core.
  const dataDir = mkdtempSync(path.join(tmpdir(), "agetor-help-"));
  try {
    const run = (...args: string[]) => {
      const res = Bun.spawnSync(
        [process.execPath, path.resolve(import.meta.dir, "index.ts"), "--no-daemon", "--data-dir", dataDir, ...args],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(res.exitCode).toBe(0);
      return res.stdout.toString();
    };
    const create = run("harness", "stack", "create", "--help");
    expect(create).toContain("usage: agetor harness stack create");
    expect(create).not.toContain("usage: agetor harness stack <ls");
    expect(run("help", "harness", "stack", "edit")).toContain("usage: agetor harness stack edit");
    expect(run("harness", "stack", "--help")).toContain("usage: agetor harness stack <ls");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 30_000);

test("edit documents --remove-repo and what it keeps (round 15)", () => {
  expect(USAGE["edit"]).toContain("--remove-repo <name>");
  expect(USAGE["edit"]).toMatch(/its branch\s+is kept/);
});

test("fix-round help: switch-account, stack history/preview, cooldown and restore have blocks; harness help lists them", () => {
  expect(helpFor("switch-account", undefined)!.split("\n", 1)[0]).toStartWith("usage: agetor switch-account <task-id> [--cancel]");
  expect(helpFor("harness", "stack", "history")!).toContain("--before <cursor>");
  expect(helpFor("harness", "stack", "preview")!).toContain("<stack>");
  expect(helpFor("harness", "cooldown")!).toContain("clear <account> [--model <id>]");
  expect(helpFor("harness", "restore")!).toContain("--yes");
  const edit = helpFor("harness", "stack", "edit")!;
  for (const flag of ["--add", "--remove", "--move", "--dry-run", "--yes"]) expect(edit).toContain(flag);
  expect(helpFor("harness", "stack", "create")!).toContain("--dry-run");
  const harness = USAGE.harness!;
  for (const word of ["cooldown clear", "restore", "stack"]) expect(harness).toContain(word);
  expect(usageError("switch-account").message).toStartWith("usage: agetor switch-account");
});

test("claude: every area and every verb has its own block, which --help and a misuse both find", () => {
  expect(CLAUDE_EXT_VERBS.length).toBeGreaterThan(40);
  const areas = new Set(CLAUDE_EXT_VERBS.flatMap((verb) => (verb.includes(" ") ? [verb.split(" ")[0]!] : [])));
  for (const name of [...areas, ...CLAUDE_EXT_VERBS]) {
    const block = USAGE[`claude ${name}`];
    expect(block, name).toBeDefined();
    expect(block!.split("\n", 1)[0]!, name).toStartWith(`usage: agetor claude ${name} `);
    const [first, second] = name.split(" ");
    expect(helpFor("claude", first, second), name).toBe(block);
    expect(usageError(`claude ${name}`).message, name).toBe(block!.split("\n", 1)[0]!);
  }
  // No block for a verb that does not exist.
  const known = new Set(["claude", ...[...areas, ...CLAUDE_EXT_VERBS].map((name) => `claude ${name}`)]);
  expect(Object.keys(USAGE).filter((key) => key.startsWith("claude") && !known.has(key))).toEqual([]);
  // A block names its area's verbs, and an argument after a verb still finds the verb's block.
  for (const verb of CLAUDE_EXT_VERBS) expect(USAGE[verb.includes(" ") ? `claude ${verb.split(" ")[0]}` : "claude"], verb).toContain(verb.split(" ").at(-1)!);
  expect(helpFor("claude", "answer", "some-id")).toBe(USAGE["claude answer"]);
});
