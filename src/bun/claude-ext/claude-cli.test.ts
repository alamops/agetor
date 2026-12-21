/**
 * claude-cli.ts (docs/plans/claude-mcp-plugins-parity.md §3.9) against the Claude stub's subcommands, and against small
 * shell scripts for what the stub never does (a flood, a hang, a colored message). And `extProbeCwd`, its neutral folder.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Harness, Task } from "../../shared/types.ts";
import { claudeStubPath, readStubCommands, seedStubExt, STUB_MARKETPLACE } from "../fixtures/claude/index.ts";
import { rejectionOf } from "../rejection-test-util.ts";
import type { SpawnedCommand } from "./claude-cli.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";

const AGETOR_WINDOWS_SKIP = process.platform === "win32";

/**
 * What a Claude session puts into the environment of what it starts (F30), and what a user's own environment can hold that a
 * `claude` needs: a provider switch and the Git Bash path.
 */
const INHERITED = { CLAUDE_CODE_CHILD_SESSION: "1", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_GIT_BASH_PATH: "/opt/git/bin/bash" };
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME", "AGETOR_CLAUDE_BIN", ...Object.keys(INHERITED)]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-claude-cli-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_CLAUDE_BIN = claudeStubPath();
Object.assign(process.env, INHERITED);
mkdirSync(process.env.HOME, { recursive: true });

const { makeClaudeCli, cliFolderFor, withoutClaudeSessionMarks } = await import("./claude-cli.ts");
const { ExtError } = await import("./types.ts");
const { extProbeCwd } = await import("../discovery/probe-cwd.ts");
const { dataDir } = await import("../db-path.ts");
const { endOwnChild, endVerified, readProcIdRetry } = await import("../host/process-tree.ts");
const { QUIT_CLAUDE_EXT_MS } = await import("../quit-budget.ts");

afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

let n = 0;
function account(over: Partial<Harness> = {}): { harness: Harness; dir: string } {
  const dir = path.join(ROOT, `account-${(n += 1)}`);
  mkdirSync(dir);
  return { dir, harness: { id: `claude-${n}`, kind: "claude-code", label: "Test", home: dir, ...over } as Harness };
}
/** An account whose `claude` is a shell script. */
function scripted(body: string): Harness {
  const { harness, dir } = account();
  const bin = path.join(dir, "fake-claude");
  writeFileSync(bin, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return { ...harness, bin };
}

const cli = makeClaudeCli();
const SECRET = 'tok "quoted" sécret/1';
const definition = JSON.stringify({ type: "http", url: "https://acme.example.invalid/mcp", headers: { Authorization: `Bearer ${SECRET}` } });

describe.skipIf(AGETOR_WINDOWS_SKIP)("ClaudeCli.run against the stub", () => {
  test("a definition goes in on stdin and is in no argument; the command runs in the neutral folder with the account's config", async () => {
    const { harness, dir } = account();
    const res = await cli.run(harness, { args: ["mcp", "add-json", "acme", "-", "--scope", "user"], stdin: definition, secrets: [SECRET] });
    expect(res).toMatchObject({ ok: true, exitCode: 0 });
    expect(res.message).toContain("acme");
    const [command] = readStubCommands(dir);
    expect(command!.argv).toEqual(["mcp", "add-json", "acme", "-", "--scope", "user"]);
    expect(command!.stdin).toBe(true);
    expect(command!.cwd).toBe(realpathSync(extProbeCwd()));
    expect(JSON.parse(readFileSync(path.join(dir, ".claude.json"), "utf8")).mcpServers.acme.headers.Authorization).toBe(`Bearer ${SECRET}`);
  });

  test("only the marks of another Claude session are dropped: the inherited switches, CLAUDE_CONFIG_DIR, what the account sets and the call's own variables reach the child (F30)", async () => {
    const { harness, dir } = account({ env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "9", ACME: "1" } });
    const res = await cli.run(harness, { args: ["mcp", "add-json", "acme", "-", "--scope", "user", "--client-secret"], stdin: definition, env: { MCP_CLIENT_SECRET: "client-1" } });
    expect(res.ok).toBe(true);
    const names = readStubCommands(dir)[0]!.envNames;
    expect(names).toEqual(expect.arrayContaining(["CLAUDECODE", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_GIT_BASH_PATH", "CLAUDE_CODE_MAX_OUTPUT_TOKENS", "CLAUDE_CONFIG_DIR"]));
    expect(names).not.toContain("CLAUDE_CODE_CHILD_SESSION");
    expect(names).not.toContain("CLAUDE_CODE_ENTRYPOINT");
    expect(names).toEqual(expect.arrayContaining(["ACME", "MCP_CLIENT_SECRET", "PATH", "HOME"]));
  });

  test("a task's claude and the manager's lose the same names, in any case", () => {
    const env = { CLAUDE_CODE_CHILD_SESSION: "1", claude_code_entrypoint: "cli", CLAUDECODE: "1", CLAUDE_CODE_USE_VERTEX: "1", ANTHROPIC_VERTEX_PROJECT_ID: "p", PATH: "/bin" };
    expect(Object.keys(withoutClaudeSessionMarks(env)).sort()).toEqual(["ANTHROPIC_VERTEX_PROJECT_ID", "CLAUDECODE", "CLAUDE_CODE_USE_VERTEX", "PATH"]);
  });

  test("an account with no folder of its own keeps the config folder Agetor itself was started with, and none when there is none", async () => {
    const harness = { id: "claude-code", kind: "claude-code", label: "Claude" } as Harness;
    const own = process.env.CLAUDE_CONFIG_DIR!;
    mkdirSync(own, { recursive: true });
    expect((await cli.run(harness, { args: ["mcp", "add-json", "acme", "-", "--scope", "user"], stdin: definition })).ok).toBe(true);
    expect(readStubCommands(own)).toHaveLength(1);
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      const res = await cli.run({ ...harness, bin: scripted('echo "{\\"dir\\": \\"${CLAUDE_CONFIG_DIR-unset}\\"}"').bin } as Harness, { args: ["plugin", "list"] });
      expect(res.json).toEqual({ dir: "unset" });
    } finally {
      process.env.CLAUDE_CONFIG_DIR = own;
    }
  });

  test("exit code 1 is a failure with Claude's words, and every secret is out of them", async () => {
    const { harness, dir } = account();
    seedStubExt(dir, { knobs: { cliFail: { "mcp add-json": "could not add {stdin} with {env:MCP_CLIENT_SECRET}" } } });
    const logged = (["log", "warn", "error", "info", "debug"] as const).map((m) => spyOn(console, m).mockImplementation(() => {}));
    let res: Awaited<ReturnType<typeof cli.run>>;
    let lines: string;
    try {
      res = await cli.run(harness, { args: ["mcp", "add-json", "acme", "-", "--scope", "user"], stdin: definition, env: { MCP_CLIENT_SECRET: "client-secret-1" }, secrets: [SECRET, "client-secret-1"] });
      lines = JSON.stringify(logged.map((s) => s.mock.calls));
    } finally {
      for (const s of logged) s.mockRestore();
    }
    expect(res).toMatchObject({ ok: false, exitCode: 1 });
    expect(res.message).toContain("could not add");
    expect(res.message).not.toContain("sécret");
    expect(res.message).not.toContain("client-secret-1");
    expect(lines).toBe("[[],[],[],[],[]]");
  });

  test("a plugin command: JSON on many lines, and a refused one with its fields and message", async () => {
    const { harness } = account();
    expect((await cli.run(harness, { args: ["plugin", "marketplace", "add", STUB_MARKETPLACE, "--json"] })).ok).toBe(true);
    const list = await cli.run(harness, { args: ["plugin", "list", "--json", "--available"] });
    expect(list.ok).toBe(true);
    expect(Array.isArray(list.json.available)).toBe(true);
    const failed = await cli.run(harness, { args: ["plugin", "install", "nothing@fixture-market", "--json"] });
    expect(failed.ok).toBe(false);
    expect(failed.json.outcome).toBe("failed");
    expect(failed.message).toBe(failed.json.message);
  });

  test("a connector belongs to the account, so adding one needs no folder", async () => {
    const { harness, dir } = account();
    await cli.run(harness, { args: ["mcp", "add", "--web", "notes", "https://notes.example.invalid/mcp"] });
    expect(readStubCommands(dir)).toHaveLength(1);
  });

  test("a change of scope local or project is refused in the neutral folder, before anything starts", async () => {
    const { harness, dir } = account();
    for (const args of [["mcp", "add-json", "a", "-", "--scope", "project"], ["mcp", "add-json", "a", "-", "--scope=local"], ["mcp", "add-json", "a", "-", "-s", "local"], ["mcp", "add-json", "a", "-"], ["plugin", "install", "a@b", "--scope", "project"]]) {
      const err = await rejectionOf(cli.run(harness, { args, stdin: definition }));
      expect(err).toBeInstanceOf(ExtError);
      expect(err).toMatchObject({ code: "ext-not-trusted" });
    }
    expect(readStubCommands(dir)).toEqual([]);
    const folder = mkdtempSync(path.join(ROOT, "task-"));
    expect((await cli.run(harness, { args: ["mcp", "add-json", "a", "-", "--scope", "project"], stdin: definition, cwd: folder })).ok).toBe(true);
    expect(readStubCommands(dir)[0]!.cwd).toBe(folder);
    expect(existsSync(path.join(folder, ".mcp.json"))).toBe(true);
    expect(existsSync(path.join(extProbeCwd(), ".mcp.json"))).toBe(false);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("ClaudeCli.run, what the stub never does", () => {
  const run = (body: string, deps: Parameters<typeof makeClaudeCli>[0] = {}, secrets?: string[]) => makeClaudeCli(deps).run(scripted(body), { args: ["plugin", "x"], secrets });

  test("JSON: the whole output, pretty-printed or on one line, else the last line that is JSON", async () => {
    expect((await run(`printf '{\\n  "a": [\\n    1\\n  ]\\n}\\n'`)).json).toEqual({ a: [1] });
    expect((await run(`echo '{"a": 1}'`)).json).toEqual({ a: 1 });
    expect((await run(`echo 'Updating 3 things'; echo '{"a": 1}'; echo '{"a": 2}'; echo 'done'; echo 7`)).json).toEqual({ a: 2 });
    const plain = await run("echo 'all good'");
    expect(plain).toEqual({ ok: true, exitCode: 0, message: "all good", text: "all good" });
  });

  test("without --json the whole text comes back: lines kept, no escape sequence, no secret, up to 64 KB", async () => {
    const lines = `i=0; while [ $i -lt 100 ]; do echo "line $i of a long text about nothing"; i=$((i+1)); done`;
    const res = await run(`printf '\\033[1mTitle\\033[0m with abcd1234efgh\\n\\n'; ${lines}; echo '{"a": 1}'; echo end`, {}, ["abcd1234efgh"]);
    const text = res.text!.split("\n");
    expect(text.slice(0, 3)).toEqual(["Title with •••", "", "line 0 of a long text about nothing"]);
    // A line that happens to be JSON takes nothing away from it.
    expect(text.slice(-3)).toEqual(["line 99 of a long text about nothing", '{"a": 1}', "end"]);
    expect(res.text!.length).toBeGreaterThan(2000);
    const long = await run(`head -c 300000 /dev/zero | tr '\\0' x`);
    expect(long.text).toHaveLength(64 * 1024);
    expect(long.message).toHaveLength(2000);
    expect((await run("echo no; exit 1")).text).toBeUndefined();
    const json = await makeClaudeCli().run(scripted(`echo '{"a": 1}'`), { args: ["plugin", "x", "--json"] });
    expect(json).toEqual({ ok: true, exitCode: 0, json: { a: 1 }, message: "" });
  });

  test("outcome 'failed' is a failure with exit code 0, and exit code 3 is one with any JSON", async () => {
    expect(await run(`echo '{"outcome": "failed", "message": "no such plugin"}'`)).toMatchObject({ ok: false, exitCode: 0, message: "no such plugin" });
    expect(await run(`echo '{"outcome": "ok"}'; echo 'disk full' >&2; exit 3`)).toMatchObject({ ok: false, exitCode: 3, message: "disk full" });
    expect(await run("exit 4")).toEqual({ ok: false, exitCode: 4, message: "Claude Code ended with exit code 4." });
  });

  test("the message has no escape sequences, and a secret split by one is still removed", async () => {
    const res = await run(`printf '\\033[31mbad key abcd\\033[0m1234efgh and abcd1234efgh\\033[0m\\n' >&2; exit 1`, {}, ["abcd1234efgh"]);
    expect(res.message).toBe("bad key ••• and •••");
  });

  test("a flood is read to its end and not kept: no JSON, not a success, and the child is not left blocked", async () => {
    const res = await run(`i=0; while [ $i -lt 40 ]; do head -c 100000 /dev/zero | tr '\\0' x; i=$((i+1)); done; echo '{"a":1}'`, { stdoutCapBytes: 1000 });
    // It ran to its end, but what it said is not known, so neither is whether it made its change.
    expect(res).toMatchObject({ ok: false, exitCode: 0, unknown: true });
    expect(res.json).toBeUndefined();
    expect(res.message).toContain("more than Agetor reads");
    const loud = await run(`head -c 300000 /dev/zero | tr '\\0' e >&2; exit 2`);
    expect(loud.exitCode).toBe(2);
    // A flood on stderr is cut for the message only: the answer is the exit code.
    expect(loud.unknown).toBeUndefined();
    expect(loud.message.length).toBeLessThanOrEqual(2000);
  });

  test("a claude that cannot be started, and one that leaves without reading its stdin, are answers and not crashes", async () => {
    const missing = await cli.run({ ...account().harness, bin: path.join(ROOT, "no-such-claude") } as Harness, { args: ["plugin", "list"] });
    expect(missing).toMatchObject({ ok: false, exitCode: -1 });
    expect(missing.message).toContain("could not be started");
    // Nothing ran, so nothing was changed.
    expect(missing.unknown).toBeUndefined();
    const early = await cli.run(scripted("exit 5"), { args: ["plugin", "configure", "a", "--values-stdin"], stdin: "x".repeat(2_000_000) });
    expect(early.exitCode).toBe(5);
    expect(early.unknown).toBeUndefined();
  });

  test("something claude left running that holds its output open does not hold the answer", async () => {
    // Said whole or not at all: a file read while it is empty would be pid 0.
    const harness = scripted(`sleep 300 & echo $! > "$0.child.tmp"; mv "$0.child.tmp" "$0.child"; echo '{"a": 1}'`);
    try {
      const res = await makeClaudeCli({ drainMs: 100 }).run(harness, { args: ["plugin", "x"] });
      expect(res).toMatchObject({ ok: true, json: { a: 1 } });
    } finally {
      const pid = Number(readFileSync(`${harness.bin}.child`, "utf8"));
      expect(Number.isInteger(pid) && pid > 1).toBe(true);
      const id = await readProcIdRetry(pid);
      if (id === null || id === "lookup-failed") throw new Error(`the process ${pid} this test started could not be looked at`);
      expect(id.cmd).toBe("sleep 300");
      expect((await endVerified(id)).kind).toBe("ended");
    }
  }, 20_000);

  test("past the limit the child and what it started are ended through the verified path, and the answer says so", async () => {
    const harness = scripted(`sleep 300 & echo $! > "$0.child.tmp"; mv "$0.child.tmp" "$0.child"; wait`);
    const ended: { pid: number; cmd: string; result: string }[] = [];
    const res = await makeClaudeCli({
      timeoutMs: 1_500,
      endChild: async (child, id, opts) => {
        const result = await endOwnChild(child, id, opts);
        ended.push({ pid: id.pid, cmd: id.cmd, result: result.kind });
        return result;
      },
    }).run(harness, { args: ["plugin", "x"] });
    expect(res).toMatchObject({ ok: false, exitCode: -1, unknown: true });
    expect(res.message).toContain("did not finish within 2 seconds");
    expect(ended).toHaveLength(1);
    expect(ended[0]!.cmd).toContain(harness.bin!);
    expect(ended[0]!.result).toBe("ended");
    const child = Number(readFileSync(`${harness.bin}.child`, "utf8"));
    for (const pid of [ended[0]!.pid, child]) expect(() => process.kill(pid, 0)).toThrow();
  }, 20_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a folder that is about to be removed", () => {
  const folder = (): string => {
    const dir = path.join(ROOT, `tree-${(n += 1)}`);
    mkdirSync(dir);
    return dir;
  };
  /** Says that it runs, then waits for `go` beside it, and writes into the folder it runs in. */
  // It also ends once its own file is gone (the run's folder removed after a failed test), so it never outlives the run.
  const slow = (): Harness => scripted(`: > "$0.up"; while [ ! -e "$0.go" ] && [ -e "$0" ]; do sleep 0.02; done; mkdir -p "$PWD/.claude"`);
  const until = async (file: string): Promise<void> => {
    for (let i = 0; !existsSync(file); i += 1) {
      if (i > 500) throw new Error(`${file} did not come`);
      await Bun.sleep(10);
    }
  };
  const open = () => new Promise<never>(() => {});

  test("closing waits for a command in it, refuses a new one until the end, and lets one in again after it", async () => {
    const cwd = folder();
    const cli = makeClaudeCli();
    const harness = slow();
    const run = cli.run(harness, { args: ["plugin", "install", "x"], cwd });
    await until(`${harness.bin}.up`);
    let end!: () => void;
    // What the command writes last is there when the closing ends: it waited for it.
    let written: boolean | null = null;
    const closing = cli.closeFolder(cwd, new Promise<void>((resolve) => (end = resolve))).then(() => void (written = existsSync(path.join(cwd, ".claude"))));
    // A folder nothing runs in closes at once; this one is still open to its command then.
    await cli.closeFolder(folder(), Promise.resolve());
    expect(written).toBeNull();
    writeFileSync(`${harness.bin}.go`, "");
    expect((await run).ok).toBe(true);
    await closing;
    expect(written as boolean | null).toBe(true);
    const refusal = await rejectionOf(cli.run(harness, { args: ["plugin", "list"], cwd }));
    expect(refusal).toMatchObject({ code: "ext-no-session" });
    expect(await rejectionOf(cli.during(cwd, async () => 1))).toMatchObject({ code: "ext-no-session" });
    // Another folder is not closed, and work without one never is.
    expect((await cli.run(harness, { args: ["plugin", "list"], cwd: folder() })).ok).toBe(true);
    expect(await cli.during(undefined, async () => 1)).toBe(1);
    end();
    await Bun.sleep(0);
    expect((await cli.run(harness, { args: ["plugin", "list"], cwd })).ok).toBe(true);
  });

  test("the commands of one piece of work all run, also the ones that come after the closing began", async () => {
    const cwd = folder();
    const cli = makeClaudeCli();
    const harness = slow();
    const work = cli.during(cwd, async () => {
      const first = await cli.run(harness, { args: ["mcp", "remove", "x"], cwd });
      await Bun.sleep(20);
      return [first.ok, (await cli.run(harness, { args: ["mcp", "add-json", "x"], cwd })).ok];
    });
    await until(`${harness.bin}.up`);
    const closing = cli.closeFolder(cwd, open());
    writeFileSync(`${harness.bin}.go`, "");
    expect(await work).toEqual([true, true]);
    await closing;
  });

  test("after one of its steps was ended no other runs, except the one that puts back what was taken away", async () => {
    const cwd = folder();
    const cli = makeClaudeCli({ folderWaitMs: 400 });
    const harness = scripted(`case "$2" in hang) : > "$0.up"; exec sleep 300;; esac; echo done`);
    const work = cli.during(cwd, async () => {
      const hung = await cli.run(harness, { args: ["mcp", "hang"], cwd });
      const next = await rejectionOf(cli.run(harness, { args: ["mcp", "add-json"], cwd }));
      return [hung.ok, next, (await cli.run(harness, { args: ["mcp", "add-json"], cwd, restores: true })).ok];
    });
    await until(`${harness.bin}.up`);
    await cli.closeFolder(cwd, open());
    expect(await work).toEqual([false, expect.objectContaining({ code: "ext-no-session" }), true]);
    // It belongs to work that is under way: alone it is refused like any other.
    expect(await rejectionOf(cli.run(harness, { args: ["mcp", "add-json"], cwd, restores: true }))).toMatchObject({ code: "ext-no-session" });
  }, 20_000);

  test("what puts an entry back has the time of any other command, until the folder is closed", async () => {
    const harness = scripted(`case "$2" in slow) sleep 0.6;; hang) : > "$0.up"; exec sleep 300;; esac; echo done`);
    const cli = makeClaudeCli({ folderWaitMs: 200 });
    expect((await cli.run(harness, { args: ["mcp", "slow"], cwd: folder(), restores: true })).ok).toBe(true);
    const cwd = folder();
    const hung = cli.run(harness, { args: ["mcp", "hang"], cwd, restores: true });
    await until(`${harness.bin}.up`);
    await cli.closeFolder(cwd, open());
    expect(await hung).toMatchObject({ ok: false, unknown: true, message: "The task was closed before Claude Code had finished, so it was stopped." });
  }, 20_000);

  test("a worktree is one folder by the path the task has and by its real one", async () => {
    const real = folder();
    const worktreesDir = `${real}-link`;
    symlinkSync(real, worktreesDir);
    mkdirSync(path.join(real, "t1"));
    const cli = makeClaudeCli({ worktreesDir });
    let finish!: () => void;
    let closed = false;
    const work = cli.during(path.join(real, "t1"), () => new Promise<void>((resolve) => (finish = resolve)));
    const closing = cli.closeFolder(path.join(worktreesDir, "t1"), open()).then(() => void (closed = true));
    // Its neighbour, in which nothing runs, is closed by then.
    mkdirSync(path.join(real, "t2"));
    await cli.closeFolder(path.join(worktreesDir, "t2"), open());
    expect(closed).toBe(false);
    finish();
    await Promise.all([work, closing]);
    for (const at of [real, worktreesDir]) expect(await rejectionOf(cli.during(path.join(at, "t1"), async () => 1))).toMatchObject({ code: "ext-no-session" });
  });

  test("one that takes too long is ended, with nothing written afterwards", async () => {
    const cwd = folder();
    const cli = makeClaudeCli({ folderWaitMs: 100 });
    const harness = slow();
    let pid = 0;
    const run = cli.run(harness, { args: ["plugin", "install", "x"], cwd, onSpawn: async (id) => void (pid = id.pid) });
    await until(`${harness.bin}.up`);
    let end!: () => void;
    await cli.closeFolder(cwd, new Promise<void>((resolve) => (end = resolve)));
    expect(await run).toMatchObject({ ok: false, message: "The task was closed before Claude Code had finished, so it was stopped." });
    // Gone, not only given up on: nothing is left that could still write.
    expect(pid).toBeGreaterThan(1);
    expect(() => process.kill(pid, 0)).toThrow();
    writeFileSync(`${harness.bin}.go`, "");
    expect(readdirSync(cwd)).toEqual([]);
    end();
    await Bun.sleep(0);
    expect((await cli.run(harness, { args: ["plugin", "list"], cwd })).ok).toBe(true);
  }, 20_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("the core is about to exit", () => {
  const until = async (file: string): Promise<void> => {
    for (let i = 0; !existsSync(file); i += 1) {
      if (i > 500) throw new Error(`${file} did not come`);
      await Bun.sleep(10);
    }
  };
  /** Says that it runs, then waits for `go` beside it; it also ends once its own file is gone, so it never outlives the run. */
  const slow = (): Harness => scripted(`: > "$0.up"; while [ ! -e "$0.go" ] && [ -e "$0" ]; do sleep 0.02; done`);

  test("an edit under way is waited for and finishes its next command; no other edit or command starts", async () => {
    const cli = makeClaudeCli();
    const harness = slow();
    expect(cli.working()).toBe(false);
    let edited = false;
    const edit = cli.during(undefined, async () => {
      const removed = await cli.run(harness, { args: ["mcp", "remove", "x", "--scope", "user"] });
      const added = await cli.run(harness, { args: ["mcp", "add-json", "x", "-", "--scope", "user"] });
      edited = true;
      return [removed.ok, added.ok];
    });
    await until(`${harness.bin}.up`);
    expect(cli.working()).toBe(true);
    let editedFirst: boolean | null = null;
    const settling = cli.settle(30_000).then(() => void (editedFirst = edited));
    expect(await rejectionOf(cli.during(undefined, async () => 1))).toMatchObject({ code: "ext-no-session" });
    expect(await rejectionOf(cli.run(harness, { args: ["plugin", "list"] }))).toMatchObject({ code: "ext-no-session" });
    expect(editedFirst).toBeNull();
    writeFileSync(`${harness.bin}.go`, "");
    expect(await edit).toEqual([true, true]);
    await settling;
    expect(editedFirst as boolean | null).toBe(true);
    expect(cli.working()).toBe(false);
  });

  test("work an edit started that outlives it is not part of it: an exit refuses its command", async () => {
    const cli = makeClaudeCli();
    const harness = scripted(`echo '{}'`);
    let later!: () => Promise<unknown>;
    const fired = new Promise<unknown>((resolve) => {
      later = () => {
        const p = cli.run(harness, { args: ["plugin", "list", "--json"] }).catch((e: unknown) => e);
        resolve(p);
        return p;
      };
    });
    await cli.during(undefined, async () => {
      // As a session caught up in the background after a change: it inherits the edit's async context.
      setTimeout(() => void later(), 30);
    });
    void cli.settle(1_000);
    expect(await (await fired)).toMatchObject({ code: "ext-no-session" });
  });

  test("the wait is bounded, and a second call waits for the same end; past it the edit's command is ended through the verified path, and no other starts", async () => {
    const ended: { pid: number; result: string }[] = [];
    const cli = makeClaudeCli({
      endChild: async (child, id, opts) => {
        const result = await endOwnChild(child, id, opts);
        ended.push({ pid: id.pid, result: result.kind });
        return result;
      },
    });
    const harness = slow();
    const edit = cli.during(undefined, async () => {
      const removed = await cli.run(harness, { args: ["mcp", "remove", "x", "--scope", "user"] });
      return [removed, await rejectionOf(cli.run(harness, { args: ["mcp", "add-json", "x", "-", "--scope", "user"] }))] as const;
    });
    await until(`${harness.bin}.up`);
    const started = performance.now();
    const first = cli.settle(200);
    expect(cli.settle(60_000)).toBe(first);
    expect(await Promise.race([first.then(() => "ended"), Bun.sleep(5_000).then(() => "still waiting")])).toBe("ended");
    expect(performance.now() - started).toBeLessThan(5_000);
    const [removed, next] = await edit;
    expect(removed).toMatchObject({ ok: false, exitCode: -1, unknown: true });
    expect(removed.message).toContain("Agetor was closing and stopped Claude Code");
    expect(next).toMatchObject({ code: "ext-no-session" });
    expect(ended).toHaveLength(1);
    expect(ended[0]!.result).toBe("ended");
    expect(() => process.kill(ended[0]!.pid, 0)).toThrow();
    expect(cli.working()).toBe(false);
  }, 20_000);

  test("an edit's command is told to the edit with its pid, then with its identity, before it is awaited", async () => {
    const cli = makeClaudeCli();
    const harness = slow();
    const seen: SpawnedCommand[] = [];
    const run = cli.during(undefined, () => cli.run(harness, { args: ["mcp", "remove", "x", "--scope", "user"], onSpawn: async (id) => void seen.push({ ...id }) }));
    await until(`${harness.bin}.up`);
    for (let i = 0; seen.length < 2; i += 1) {
      if (i > 500) throw new Error("not told twice");
      await Bun.sleep(10);
    }
    expect(seen[0]).toEqual({ pid: seen[1]!.pid, start: null, cmd: null });
    expect(seen[1]!.start).not.toBeNull();
    expect(seen[1]!.cmd).toContain(harness.bin!);
    // Still running: it was told before it ended.
    expect(existsSync(`${harness.bin}.go`)).toBe(false);
    writeFileSync(`${harness.bin}.go`, "");
    expect((await run).ok).toBe(true);
  });

  test("an edit's command is noted as about to start before it starts; one that cannot be noted never starts, and changed nothing", async () => {
    const cli = makeClaudeCli();
    const harness = slow();
    const seen: string[] = [];
    const run = cli.during(undefined, () => cli.run(harness, {
      args: ["mcp", "remove", "x", "--scope", "user"],
      beforeSpawn: async () => void seen.push(existsSync(`${harness.bin}.up`) ? "noted after it started" : "noted before it started"),
      onSpawn: async (id) => void seen.push(id.start === null ? "pid" : "identity"),
    }));
    await until(`${harness.bin}.up`);
    // Let go once its identity was read: a command that ends before that is never told with it, and a loaded runner ended it so.
    // Let go also when the wait fails, so the command does not run on into the next test.
    try {
      for (let i = 0; !seen.includes("identity"); i += 1) {
        if (i > 500) throw new Error("its identity was not told");
        await Bun.sleep(10);
      }
    } finally {
      writeFileSync(`${harness.bin}.go`, "");
      await run;
    }
    expect((await run).ok).toBe(true);
    expect(seen).toEqual(["noted before it started", "pid", "identity"]);

    const other = slow();
    const refused = await cli.during(undefined, () => cli.run(other, {
      args: ["mcp", "remove", "x", "--scope", "user"],
      beforeSpawn: async () => {
        throw new Error("disk full");
      },
    }));
    expect(refused).toMatchObject({ ok: false, exitCode: -1 });
    expect(refused.unknown).toBeUndefined();
    expect(refused.message).toStartWith("Claude Code could not be started");
    // A command that started would still be waiting for its go file, and the run would not have answered.
    expect(existsSync(`${other.bin}.up`)).toBe(false);
  }, 20_000);

  test("a command the edit could not note is ended at once, and the answer says the change may have been made", async () => {
    const cli = makeClaudeCli();
    const harness = slow();
    const res = await cli.during(undefined, () => cli.run(harness, {
      args: ["mcp", "remove", "x", "--scope", "user"],
      onSpawn: async () => {
        throw new Error("disk full");
      },
    }));
    expect(res).toMatchObject({ ok: false, exitCode: -1, unknown: true });
    expect(res.message).toContain("could not note the Claude Code command");
    expect(existsSync(`${harness.bin}.go`)).toBe(false);
  });

  test("a command whose note was still being written when the wait ran out does not start", async () => {
    const cli = makeClaudeCli();
    const harness = slow();
    const noting = Promise.withResolvers<void>();
    const noted = Promise.withResolvers<void>();
    const run = rejectionOf(cli.during(undefined, () => cli.run(harness, {
      args: ["mcp", "remove", "x", "--scope", "user"],
      beforeSpawn: () => (noting.resolve(), noted.promise),
    })));
    await noting.promise;
    await cli.settle(50);
    noted.resolve();
    // One that started would wait for its go file: the run would not answer.
    expect(await Promise.race([run, Bun.sleep(3_000).then(() => "it started")])).toMatchObject({ code: "ext-no-session" });
    expect(existsSync(`${harness.bin}.up`)).toBe(false);
    writeFileSync(`${harness.bin}.go`, "");
  }, 20_000);

  test("what puts an entry back runs also when neither it nor its process could be noted", async () => {
    const cli = makeClaudeCli();
    const harness = slow();
    writeFileSync(`${harness.bin}.go`, "");
    const fails = async (): Promise<never> => {
      throw new Error("disk full");
    };
    const res = await cli.during(undefined, () => cli.run(harness, { args: ["mcp", "add-json", "x", "-", "--scope", "user"], stdin: "{}", restores: true, beforeSpawn: fails, onSpawn: fails }));
    expect(res).toMatchObject({ ok: true, exitCode: 0 });
    expect(existsSync(`${harness.bin}.up`)).toBe(true);
  });

  test("a command that ignores the first signal is ended within the wait, not after it", async () => {
    const cli = makeClaudeCli();
    const harness = scripted(`trap ': > "$0.term"' TERM; : > "$0.up"; while [ ! -e "$0.go" ] && [ -e "$0" ]; do sleep 0.02; done`);
    let pid = 0;
    const run = cli.during(undefined, () => cli.run(harness, { args: ["mcp", "remove", "x", "--scope", "user"], onSpawn: async (id) => void (pid = id.pid) }));
    await until(`${harness.bin}.up`);
    const started = performance.now();
    const at = Date.now();
    await cli.settle(QUIT_CLAUDE_EXT_MS);
    const took = performance.now() - started;
    expect(() => process.kill(pid, 0)).toThrow();
    expect(statSync(`${harness.bin}.term`).mtimeMs - at).toBeLessThan(QUIT_CLAUDE_EXT_MS);
    // The edit itself had most of it; a little over is the reading of the process list.
    expect(took).toBeGreaterThan(QUIT_CLAUDE_EXT_MS / 2);
    expect(took).toBeLessThan(QUIT_CLAUDE_EXT_MS + 1_000);
    expect(await run).toMatchObject({ ok: false, unknown: true });
  }, 30_000);

  test("an identity is told once two reads agree: the line of a script that replaces itself by claude is not", async () => {
    const shim = "/usr/bin/env node /opt/claude mcp remove x";
    const own = "node /opt/claude mcp remove x";
    const start = "2026-12-17T00:00:05Z";
    const reads = [shim, own, own];
    let asked = 0;
    const harness = slow();
    const told: (string | null)[] = [];
    const run = makeClaudeCli({ readId: async (pid) => ({ pid, start, cmd: reads[Math.min(asked++, reads.length - 1)]! }) })
      .run(harness, { args: ["mcp", "remove", "x", "--scope", "user"], onSpawn: async (id) => void told.push(id.cmd) });
    await until(`${harness.bin}.up`);
    for (let i = 0; told.length < 2; i += 1) {
      if (i > 500) throw new Error("not told twice");
      await Bun.sleep(10);
    }
    writeFileSync(`${harness.bin}.go`, "");
    expect((await run).ok).toBe(true);
    expect(told).toEqual([null, own]);
  });

  test("one whose reads never agree is known by its pid only", async () => {
    let asked = 0;
    const harness = slow();
    const told: (string | null)[] = [];
    // The command ends only once its line was read three times: one that ends at once is read once, and so tells nothing.
    await makeClaudeCli({
      readId: async (pid) => {
        if ((asked += 1) === 3) writeFileSync(`${harness.bin}.go`, "");
        return { pid, start: "2026-12-17T00:00:05Z", cmd: `line ${asked}` };
      },
    })
      .run(harness, { args: ["mcp", "remove", "x", "--scope", "user"], onSpawn: async (id) => void told.push(id.cmd) });
    expect(told).toEqual([null]);
    expect(asked).toBeGreaterThan(2);
  });

  test("a command that ended while its identity was being read answers at once, and its end is told", async () => {
    const harness = slow();
    writeFileSync(`${harness.bin}.go`, "");
    const ended: number[] = [];
    let pid = 0;
    // A `ps` that does not come back.
    const run = makeClaudeCli({ readId: () => new Promise(() => {}) }).run(harness, {
      args: ["mcp", "remove", "x", "--scope", "user"],
      onSpawn: async (id) => void (pid = id.pid),
      onExit: (of) => void ended.push(of),
    });
    expect(await Promise.race([run, Bun.sleep(3_000).then(() => "still waiting")])).toMatchObject({ ok: true });
    expect(ended).toEqual([pid]);
  });

  test("a launcher that takes a while before it replaces itself by claude is told again, under the line it has then", async () => {
    const start = "2026-12-17T00:00:05Z";
    let line = "/bin/sh /opt/launcher mcp remove x";
    let asked = 0;
    const harness = slow();
    const told: (string | null)[] = [];
    const run = makeClaudeCli({ readId: async (pid) => ((asked += 1), { pid, start, cmd: line }) })
      .run(harness, { args: ["mcp", "remove", "x", "--scope", "user"], onSpawn: async (id) => void told.push(id.cmd) });
    const twice = async (n: number) => {
      for (let i = 0; told.length < n && i < 400; i += 1) await Bun.sleep(10);
    };
    await twice(2);
    line = "/opt/claude mcp remove x";
    await twice(3);
    expect(told).toEqual([null, "/bin/sh /opt/launcher mcp remove x", "/opt/claude mcp remove x"]);
    writeFileSync(`${harness.bin}.go`, "");
    expect((await run).ok).toBe(true);
    const before = asked;
    await Bun.sleep(600);
    expect(asked).toBe(before);
  });
});

describe("cliFolderFor", () => {
  const task = { id: "t1", workdir: "/r/a" } as Task;
  const cwd = "/worktrees/t1";

  test("the task's folder only for local and project, and only when it is trusted; everything else is the neutral folder", async () => {
    const asked: string[] = [];
    const trusted = async (t: Task) => (asked.push(t.id), true);
    for (const scope of ["local", "project"]) expect(await cliFolderFor({ scope, task, cwd, isTrusted: trusted })).toBe(cwd);
    expect(asked).toEqual(["t1", "t1"]);
    for (const scope of ["local", "project"]) {
      expect(await cliFolderFor({ scope, task, cwd, isTrusted: async () => false })).toBe(extProbeCwd());
      expect(await cliFolderFor({ scope, task, cwd, isTrusted: () => Promise.reject(new Error("lookup failed")) })).toBe(extProbeCwd());
      expect(await cliFolderFor({ scope, task, cwd: null, isTrusted: trusted })).toBe(extProbeCwd());
      expect(await cliFolderFor({ scope, task: null, cwd, isTrusted: trusted })).toBe(extProbeCwd());
    }
    for (const scope of ["user", undefined]) expect(await cliFolderFor({ scope, task, cwd, isTrusted: trusted })).toBe(extProbeCwd());
    expect(asked).toEqual(["t1", "t1"]);
  });
});

describe("extProbeCwd", () => {
  test("is <dataDir>/discovery/probe-cwd and is made when it is missing", () => {
    expect(extProbeCwd()).toBe(path.join(dataDir, "discovery", "probe-cwd"));
    expect(statSync(extProbeCwd()).isDirectory()).toBe(true);
  });

  test("is the one copy: no other production file names the folder, and both older callers use it", () => {
    const root = path.join(import.meta.dir, "..");
    const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    expect(files.length).toBeGreaterThan(100);
    const read = (f: string) => readFileSync(path.join(root, f), "utf8");
    expect(files.filter((f) => /["'`]probe-cwd["'`]/.test(read(f)))).toEqual([path.join("discovery", "probe-cwd.ts")]);
    for (const f of ["model-discovery.ts", path.join("usage", "claude-usage.ts")]) expect(read(f)).toContain("extProbeCwd()");
  });
});
