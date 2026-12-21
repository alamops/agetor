/**
 * config-read.ts (docs/plans/claude-mcp-plugins-parity.md §3.6 step 1, §3.7, §3.18) over real temporary folders, real git
 * repositories with worktrees, and a stand-in for the disclaim helper that logs what it runs.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Harness } from "../../shared/types.ts";
import { rejectionMessage } from "../rejection-test-util.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";

const AGETOR_WINDOWS_SKIP = process.platform === "win32";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME", "AGETOR_DISCLAIM_BIN", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-config-read-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.GIT_CONFIG_GLOBAL = path.join(ROOT, "gitconfig-none");
process.env.GIT_CONFIG_NOSYSTEM = "1";

const { makeConfigRead, settingsLayers } = await import("./config-read.ts");
const { ExtError } = await import("./types.ts");
const { readTaskDirFile, taskDirRealpath } = await import("../task-dir-fs.ts");
const { lookupChild } = await import("../claude-trust.ts");
const { getDisclaimSwitch, setDisclaimSwitch, disclaimEnabled } = await import("../disclaim.ts");

const savedSwitch = getDisclaimSwitch();
const savedBin = process.env.AGETOR_DISCLAIM_BIN;
afterEach(() => {
  setDisclaimSwitch(savedSwitch);
  if (savedBin === undefined) delete process.env.AGETOR_DISCLAIM_BIN;
  else process.env.AGETOR_DISCLAIM_BIN = savedBin;
});
afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

/** The switch on, with a helper that runs (or, `refuse`, does not run) what it is given. Returns the command lines it got. */
function disclaimWith(refuse = false): () => string[] {
  const dir = mkdtempSync(path.join(ROOT, "disclaim-"));
  const log = path.join(dir, "log");
  writeFileSync(log, "");
  const bin = path.join(dir, "helper");
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$*" | /usr/bin/tr '\\n' ' ' >> '${log}'\necho >> '${log}'\n${refuse ? "exit 1" : 'exec "$@"'}\n`, { mode: 0o755 });
  process.env.AGETOR_DISCLAIM_BIN = bin;
  setDisclaimSwitch(true);
  expect(disclaimEnabled()).toBe(true);
  return () => readFileSync(log, "utf8").split("\n").filter(Boolean);
}

const fresh = (name: string): string => mkdtempSync(path.join(ROOT, `${name}-`));
function put(file: string, value: unknown): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  return file;
}
const mcp = (...names: string[]) => ({ mcpServers: Object.fromEntries(names.map((n) => [n, { command: "node", args: [n] }])) });
function account(): { harness: Harness; dir: string } {
  const dir = fresh("account");
  return { dir, harness: { id: `claude-${path.basename(dir)}`, kind: "claude-code", label: "Test", home: dir } as Harness };
}

function git(args: string[], cwd: string): void {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
}
function repo(): string {
  const dir = fresh("repo");
  git(["init"], dir);
  git(["commit", "--allow-empty", "-m", "init"], dir);
  return dir;
}
function worktree(main: string): string {
  const dir = path.join(fresh("wt"), "task");
  git(["worktree", "add", "-b", path.basename(path.dirname(dir)), dir], main);
  return dir;
}

/** A bare repository with one commit. `dotGit`: the folder itself holds `.git`, as after `git config core.bare true`. */
function bareRepo(dotGit = false): string {
  if (dotGit) {
    const dir = repo();
    git(["config", "core.bare", "true"], dir);
    return dir;
  }
  const dir = path.join(fresh("bare"), "project.git");
  git(["clone", "--bare", repo(), dir], ROOT);
  return dir;
}

const read = makeConfigRead();
/** What the chain holds below this file's own folder: the machine's `/tmp/.mcp.json` is not ours. */
async function chain(cwd: string, r = read) {
  const got = await r.readProjectMcpChain(cwd);
  return got === "unknown" ? got : got.filter((f) => f.folder === ROOT || f.folder.startsWith(`${ROOT}/`));
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("readProjectMcpChain", () => {
  let top: string, mid: string, low: string;
  beforeEach(() => {
    top = fresh("chain");
    mid = path.join(top, "mid");
    low = path.join(mid, "low");
    mkdirSync(low, { recursive: true });
  });

  for (const mode of ["in-process", "disclaimed"] as const) {
    test(`three folders, nearest first, each with its own servers (${mode})`, async () => {
      if (mode === "disclaimed") disclaimWith();
      put(path.join(top, ".mcp.json"), mcp("outer", "shared"));
      put(path.join(mid, ".mcp.json"), mcp("middle"));
      put(path.join(low, ".mcp.json"), mcp("shared"));
      const got = await chain(low);
      if (got === "unknown") throw new Error("unknown");
      expect(got.map((f) => [f.folder, Object.keys(f.servers)])).toEqual([[low, ["shared"]], [mid, ["middle"]], [top, ["outer", "shared"]]]);
      expect(got[0]!.servers.shared).toEqual({ command: "node", args: ["shared"] });
    });

    test(`a missing file, one that is not JSON and one with no servers are skipped (${mode})`, async () => {
      if (mode === "disclaimed") disclaimWith();
      put(path.join(mid, ".mcp.json"), '{"mcpServers": {"half": ');
      put(path.join(low, ".mcp.json"), { mcpServers: [] });
      put(path.join(top, ".mcp.json"), mcp("outer"));
      expect(await chain(low)).toEqual([{ folder: top, servers: mcp("outer").mcpServers }]);
    });

    test(`a file over 1 MB, or a pipe, makes the whole answer unknown; a folder is no file, as for Claude (${mode})`, async () => {
      if (mode === "disclaimed") disclaimWith();
      put(path.join(low, ".mcp.json"), mcp("near"));
      const big = put(path.join(top, ".mcp.json"), JSON.stringify({ ...mcp("outer"), pad: "x".repeat(1024 * 1024) }));
      expect(await chain(low)).toBe("unknown");
      writeFileSync(big, JSON.stringify(mcp("outer")));
      expect(await chain(low)).not.toBe("unknown"); // the size was the reason
      // Claude cannot read a folder as a file and loads nothing from it: the other files still count.
      mkdirSync(path.join(mid, ".mcp.json"));
      expect(await chain(low)).toEqual([
        { folder: low, servers: mcp("near").mcpServers },
        { folder: top, servers: mcp("outer").mcpServers },
      ]);
      // What a pipe gives is decided when it is opened, so it is never opened here (the answer comes at once) and stays unknown.
      const pipe = path.join(low, "pipe-holder");
      mkdirSync(pipe);
      expect(Bun.spawnSync(["/usr/bin/mkfifo", path.join(pipe, ".mcp.json")]).exitCode).toBe(0);
      const started = Date.now();
      expect(await chain(pipe)).toBe("unknown");
      expect(Date.now() - started).toBeLessThan(4000);
    });
  }

  test("a byte order mark hides no server", async () => {
    put(path.join(low, ".mcp.json"), `\uFEFF${JSON.stringify(mcp("marked"))}`);
    expect(await chain(low)).toEqual([{ folder: low, servers: mcp("marked").mcpServers }]);
  });

  test("a linked working folder: the parents are the real folder's, where Claude looks", async () => {
    put(path.join(mid, ".mcp.json"), mcp("real-parent"));
    const elsewhere = fresh("elsewhere");
    put(path.join(elsewhere, ".mcp.json"), mcp("link-parent"));
    symlinkSync(low, path.join(elsewhere, "link"));
    expect(await chain(path.join(elsewhere, "link"))).toEqual([{ folder: mid, servers: mcp("real-parent").mcpServers }]);
  });

  test("a working folder that cannot be resolved is unknown", async () => {
    expect(await read.readProjectMcpChain(path.join(top, "gone"))).toBe("unknown");
  });

  test("with the switch on every read is a disclaimed child, and nothing is read in-process when the helper does not run", async () => {
    put(path.join(low, ".mcp.json"), mcp("near"));
    const lines = disclaimWith();
    expect(await chain(low)).toEqual([{ folder: low, servers: mcp("near").mcpServers }]);
    for (const folder of [low, mid, top]) expect(lines().filter((l) => l.includes(` ${path.join(folder, ".mcp.json")} `))).toHaveLength(1);
    expect(lines().some((l) => l.includes("/bin/realpath") && l.includes(` ${low} `))).toBe(true);
    disclaimWith(true);
    expect(await read.readProjectMcpChain(low)).toBe("unknown");
    expect(await read.readPluginServersOnDisk(account().harness, low)).toEqual([]);
  });

  test("a quick error is tried once more and the second answer counts; a slow one is not tried again", async () => {
    put(path.join(low, ".mcp.json"), mcp("near"));
    const target = path.join(low, ".mcp.json");
    let clock = 0;
    let tries = 0;
    const failing = (fails: number, ms: number) => {
      tries = 0;
      return makeConfigRead({
        now: () => clock,
        readTaskDirFile: async (p, max) => {
          if (p !== target) return { kind: "missing" };
          tries += 1;
          if (tries > fails) return readTaskDirFile(p, max);
          clock += ms;
          return { kind: "error", message: "Operation not permitted" };
        },
      });
    };
    expect(await chain(low, failing(1, 5))).toEqual([{ folder: low, servers: mcp("near").mcpServers }]);
    expect(tries).toBe(2);
    expect(await chain(low, failing(2, 5))).toBe("unknown");
    expect(tries).toBe(2);
    expect(await chain(low, failing(1, 10_000))).toBe("unknown");
    expect(tries).toBe(1);
  });

  test("all folders are read at the same time", async () => {
    let open = 0;
    let most = 0;
    const slow = makeConfigRead({
      readTaskDirFile: async () => {
        open += 1;
        most = Math.max(most, open);
        await Promise.resolve();
        await Promise.resolve();
        open -= 1;
        return { kind: "missing" };
      },
    });
    expect(await slow.readProjectMcpChain(low)).toEqual([]);
    expect(most).toBe(low.split("/").length);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("resolveRepoRoots", () => {
  test("a worktree: its own root and the main checkout; a plain checkout: the same path twice; a subfolder: its checkout", async () => {
    const main = repo();
    const wt = worktree(main);
    mkdirSync(path.join(wt, "pkg", "a"), { recursive: true });
    expect(await read.resolveRepoRoots(wt)).toEqual({ top: wt, main, bare: false });
    expect(await read.resolveRepoRoots(path.join(wt, "pkg", "a"))).toEqual({ top: wt, main, bare: false });
    expect(await read.resolveRepoRoots(main)).toEqual({ top: main, main, bare: false });
  });

  test("a worktree of a bare repository: the bare folder is the key, and says that it is bare", async () => {
    for (const main of [bareRepo(), bareRepo(true)]) {
      const wt = worktree(main);
      expect(await read.resolveRepoRoots(wt)).toEqual({ top: wt, main, bare: true });
    }
    // Another worktree's path or branch that reads like the field does not make the repository bare.
    const main = repo();
    git(["worktree", "add", "-b", "bare", path.join(fresh("wt"), "bare")], main);
    expect(await read.resolveRepoRoots(main)).toEqual({ top: main, main, bare: false });
  });

  test("outside a repository and for a folder that only points at one it says so; for a missing folder, and when git cannot start, it could not tell", async () => {
    const main = repo();
    expect(await read.resolveRepoRoots(fresh("plain"))).toBe("outside");
    expect(await read.resolveRepoRoots(path.join(ROOT, "not-there"))).toBe("unknown");
    const pretender = fresh("pretender");
    put(path.join(pretender, ".git"), `gitdir: ${path.join(main, ".git")}\n`);
    expect(await read.resolveRepoRoots(pretender)).toBe("elsewhere");
    expect(await read.resolveRepoRoots(main)).toMatchObject({ main });
    disclaimWith(true);
    expect(await read.resolveRepoRoots(main)).toBe("unknown");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("readClaudeOwnApprovals", () => {
  const names = (r: { approved: Set<string>; rejected: Set<string> }) => ({ approved: [...r.approved].sort(), rejected: [...r.rejected].sort() });

  test("the three places: .claude.json for the main checkout and the working folder, the account's settings, the main checkout's untracked local file", async () => {
    const main = repo();
    const wt = worktree(main);
    const { harness, dir } = account();
    put(path.join(dir, ".claude.json"), {
      projects: {
        [main]: { enabledMcpjsonServers: ["from-main"], disabledMcpjsonServers: ["no-main"] },
        [wt]: { enabledMcpjsonServers: ["from-cwd"] },
        "/somewhere/else": { enabledMcpjsonServers: ["other-repository"] },
      },
    });
    put(path.join(dir, "settings.json"), { enabledMcpjsonServers: ["from-account"], disabledMcpjsonServers: ["no-account", 7] });
    put(path.join(main, ".claude", "settings.local.json"), { enabledMcpjsonServers: ["from-local"], disabledMcpjsonServers: ["no-local"] });
    // What a clone can ship counts for nothing: the repository's settings, and the worktree's own local file.
    put(path.join(main, ".claude", "settings.json"), { enabledMcpjsonServers: ["shipped"], enableAllProjectMcpServers: true });
    put(path.join(wt, ".claude", "settings.json"), { enabledMcpjsonServers: ["shipped-too"] });
    put(path.join(wt, ".claude", "settings.local.json"), { enabledMcpjsonServers: ["worktree-local"] });
    expect(names(await read.readClaudeOwnApprovals(harness, { main, cwd: wt }))).toEqual({
      approved: ["from-account", "from-cwd", "from-local", "from-main"],
      rejected: ["no-account", "no-local", "no-main"],
    });
    const link = path.join(fresh("link"), "to-wt");
    symlinkSync(wt, link);
    expect((await read.readClaudeOwnApprovals(harness, { main: null, cwd: link })).approved).toEqual(new Set(["from-cwd", "from-account"]));
  });

  const local = { enabledMcpjsonServers: ["self-approved"] };
  const localApproved = async (main: string) => (await read.readClaudeOwnApprovals(account().harness, { main, cwd: main })).approved.has("self-approved");

  test("where Claude keeps \"Only me\" cannot be told, no local file's approval counts, not even the main checkout's", async () => {
    const main = repo();
    const sub = path.join(main, "pkg");
    mkdirSync(sub);
    put(path.join(main, ".claude", "settings.local.json"), local);
    const approved = async (r: ReturnType<typeof makeConfigRead>) =>
      (await r.readClaudeOwnApprovals(account().harness, { main, cwd: sub })).approved.has("self-approved");
    // Who owns the checkout could not be looked up, so the place is unknown.
    expect(await approved(makeConfigRead({ taskDirOwners: async () => null }))).toBe(false);
    expect(await approved(read)).toBe(true);
  });

  test("nor does the working folder's own, in a worktree, and nothing is thrown", async () => {
    const main = repo();
    const wt = worktree(main);
    put(path.join(wt, ".claude", "settings.local.json"), local);
    const unknown = makeConfigRead({ taskDirOwners: async () => null });
    expect(names(await unknown.readClaudeOwnApprovals(account().harness, { main, cwd: wt }))).toEqual({ approved: [], rejected: [] });
    // Where Claude is known to keep it in the working folder, the same file counts.
    const other = makeConfigRead({ taskDirOwners: async () => ({ root: -1, git: -1, claude: null }) });
    expect(names(await other.readClaudeOwnApprovals(account().harness, { main, cwd: wt })).approved).toEqual(["self-approved"]);
  });

  test("a local settings file git tracks counts as absent, under any spelling of its name", async () => {
    const main = repo();
    put(path.join(main, ".claude", "settings.local.json"), local);
    expect(await localApproved(main)).toBe(true);
    git(["add", "-f", ".claude/settings.local.json"], main);
    expect(await localApproved(main)).toBe(false);

    const other = repo();
    put(path.join(other, ".claude", "Settings.Local.json"), local);
    git(["add", "-f", ".claude"], other);
    expect(await localApproved(other)).toBe(false);
    // Git's answer alone refuses it, where the real path keeps the spelling it was asked for.
    const asAsked = makeConfigRead({ taskDirRealpath: async (p) => p });
    expect((await asAsked.readClaudeOwnApprovals(account().harness, { main: other, cwd: other })).approved.size).toBe(0);
    const third = repo();
    put(path.join(third, ".Claude", "settings.local.json"), local);
    git(["add", "-f", ".Claude"], third);
    expect((await asAsked.readClaudeOwnApprovals(account().harness, { main: third, cwd: third })).approved.size).toBe(0);
  });

  // Only macOS here: its disks ignore case, and the real path is the spelling on disk. Windows does the same, and has no run here.
  test.skipIf(process.platform !== "darwin")("S23: the user's own file counts however the disk spells its folder, still not when git tracks it", async () => {
    const main = repo();
    put(path.join(main, ".Claude", "Settings.local.json"), local);
    expect(await localApproved(main)).toBe(true);
    git(["add", "-f", ".Claude"], main);
    expect(await localApproved(main)).toBe(false);
  });

  test("a local settings file reached through a link the repository ships counts as absent", async () => {
    const main = repo();
    put(path.join(main, "shipped", "settings.local.json"), local);
    symlinkSync("shipped", path.join(main, ".claude"));
    git(["add", "-f", "."], main);
    expect(await localApproved(main)).toBe(false);
    const second = repo();
    put(path.join(second, "elsewhere.json"), local);
    mkdirSync(path.join(second, ".claude"));
    symlinkSync("../elsewhere.json", path.join(second, ".claude", "settings.local.json"));
    expect(await localApproved(second)).toBe(false);
  });

  /** A repository whose root is what another one ships as its `.claude` folder. */
  function claudeFolderRepo(): string {
    const dir = fresh("claude-folder");
    git(["init"], dir);
    put(path.join(dir, "settings.local.json"), local);
    git(["add", "-f", "."], dir);
    git(["commit", "-m", "x"], dir);
    return dir;
  }
  /** Every check but the ones named answers as it does for a file of the user's own. */
  const lookups = (fake: (argv: string[]) => string | undefined) =>
    makeConfigRead({ lookupChild: async (argv, cwd) => fake(argv) ?? (await lookupChild(argv, cwd)) });
  const approvedBy = async (r: ReturnType<typeof makeConfigRead>, main: string) =>
    (await r.readClaudeOwnApprovals(account().harness, { main, cwd: main })).approved.has("self-approved");

  test("a clone whose `.claude` is a submodule does not approve its own servers", async () => {
    const origin = repo();
    git(["-c", "protocol.file.allow=always", "submodule", "add", claudeFolderRepo(), ".claude"], origin);
    git(["commit", "-m", "sub"], origin);
    const main = path.join(fresh("clone"), "project");
    git(["-c", "protocol.file.allow=always", "clone", "--recurse-submodules", origin, main], ROOT);
    expect(JSON.parse(readFileSync(path.join(main, ".claude", "settings.local.json"), "utf8"))).toEqual(local); // it did arrive
    expect(await localApproved(main)).toBe(false);
    // Each of the two checks refuses it alone.
    expect(await approvedBy(lookups((a) => (a.includes("rev-parse") ? `${main}\n` : undefined)), main)).toBe(false);
    expect(await approvedBy(lookups((a) => (a.includes("ls-files") ? "" : undefined)), main)).toBe(false);
    expect(await approvedBy(lookups((a) => (a.includes("rev-parse") ? `${main}\n` : "")), main)).toBe(true);
  });

  test("a `.claude` entry in another spelling is refused too", async () => {
    const main = repo();
    put(path.join(main, ".claude", "settings.local.json"), local);
    expect(await approvedBy(lookups((a) => (a.includes("ls-files") ? ".Claude\0" : undefined)), main)).toBe(false);
    expect(await approvedBy(lookups((a) => (a.includes("ls-files") ? ".claude/settings.json\0" : undefined)), main)).toBe(true);
  });

  test("a repository cloned into `.claude` does not approve servers, tracked by the outer one or not", async () => {
    const main = repo();
    git(["clone", claudeFolderRepo(), path.join(main, ".claude")], ROOT);
    expect(await localApproved(main)).toBe(false);
    const kept = repo();
    const wt = path.join(kept, ".claude");
    git(["worktree", "add", "-b", "nested", wt], claudeFolderRepo()); // `.git` is a file here
    expect(await localApproved(kept)).toBe(false);
  });

  test("files in `.claude` that look like a bare repository are never opened as one", async () => {
    const main = repo();
    git(["init", "--bare", path.join(main, ".claude")], ROOT);
    // Its config says that the outer checkout is its own, so git would name that one as the nearest.
    git(["config", "core.worktree", main], path.join(main, ".claude"));
    git(["config", "--unset", "core.bare"], path.join(main, ".claude"));
    put(path.join(main, ".claude", "settings.local.json"), local);
    expect(await localApproved(main)).toBe(false);
  });

  test("a bare repository: the worktree's own untracked local file, and nothing inside the bare folder", async () => {
    for (const main of [bareRepo(), bareRepo(true)]) {
      const wt = worktree(main);
      const { harness } = account();
      const approved = async () => [...(await read.readClaudeOwnApprovals(harness, { main, cwd: wt })).approved];
      put(path.join(main, ".claude", "settings.local.json"), { enabledMcpjsonServers: ["in-the-bare-folder"] });
      expect(await approved()).toEqual([]);
      put(path.join(wt, ".claude", "settings.local.json"), local);
      expect(await approved()).toEqual(["self-approved"]);
      git(["add", "-f", "."], wt);
      expect(await approved()).toEqual([]);
    }
  });

  test("a git check that fails counts as tracked", async () => {
    const main = repo();
    put(path.join(main, ".claude", "settings.local.json"), local);
    const asked: string[][] = [];
    const failing = makeConfigRead({ lookupChild: async (argv) => (asked.push(argv), null) });
    expect((await failing.readClaudeOwnApprovals(account().harness, { main, cwd: main })).approved.size).toBe(0);
    expect(asked).toHaveLength(2);
    for (const check of ["ls-files", "rev-parse"]) {
      const one = makeConfigRead({ lookupChild: async (argv, cwd) => (argv.includes(check) ? null : lookupChild(argv, cwd)) });
      expect(await approvedBy(one, main)).toBe(false);
    }
    expect(await localApproved(main)).toBe(true);
  });

  test("unreadable or malformed files record nothing, and nothing throws", async () => {
    const main = repo();
    const { harness, dir } = account();
    expect(names(await read.readClaudeOwnApprovals(harness, { main, cwd: main }))).toEqual({ approved: [], rejected: [] });
    put(path.join(dir, ".claude.json"), "{ not json");
    put(path.join(dir, "settings.json"), { enabledMcpjsonServers: "all" });
    expect(names(await read.readClaudeOwnApprovals(harness, { main, cwd: main }))).toEqual({ approved: [], rejected: [] });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("readPluginServersOnDisk", () => {
  function install(dir: string, id: string, files: Record<string, unknown>, record: Record<string, unknown> = { scope: "user" }, installPath = path.join(dir, "plugins", "cache", id.replace("@", "-"), "1.0.0")): string {
    for (const [rel, value] of Object.entries(files)) put(path.join(installPath, rel), value);
    const file = path.join(dir, "plugins", "installed_plugins.json");
    let plugins: Record<string, unknown[]> = {};
    try {
      plugins = JSON.parse(readFileSync(file, "utf8")).plugins;
    } catch {
      /* the first one */
    }
    put(file, { version: 2, plugins: { ...plugins, [id]: [...(plugins[id] ?? []), { installPath, version: "1.0.0", ...record }] } });
    return installPath;
  }
  const url = (host: string) => ({ type: "http", url: `https://${host}.example.invalid/mcp` });
  const sorted = (rows: { plugin: string; server: string; url?: string }[]) => rows.sort((a, b) => a.server.localeCompare(b.server));

  for (const mode of ["in-process", "disclaimed"] as const) {
    test(`servers from .mcp.json (wrapped or bare), from the manifest as an object, a path and a list (${mode})`, async () => {
      const { harness, dir } = account();
      install(dir, "tickets@market", { ".mcp.json": { mcpServers: { api: url("tickets") } } });
      install(dir, "bare@market", { ".mcp.json": { search: url("bare") } });
      install(dir, "inline@market", { ".claude-plugin/plugin.json": { name: "inline", mcpServers: { local: { command: "node" } } } });
      install(dir, "pathed@market", { ".claude-plugin/plugin.json": { mcpServers: "./config/servers.json" }, "config/servers.json": { mcpServers: { deep: url("deep") } } });
      install(dir, "listed@market", { ".claude-plugin/plugin.json": { mcpServers: ["./a.json", { b: url("b") }] }, "a.json": { a: url("a") } });
      install(dir, "notes@market", { ".claude-plugin/plugin.json": { name: "notes" } });
      if (mode === "disclaimed") disclaimWith();
      expect(sorted(await read.readPluginServersOnDisk(harness))).toEqual([
        { plugin: "bare", server: "plugin:bare:search", url: url("bare").url },
        { plugin: "inline", server: "plugin:inline:local" },
        { plugin: "listed", server: "plugin:listed:a", url: url("a").url },
        { plugin: "listed", server: "plugin:listed:b", url: url("b").url },
        { plugin: "pathed", server: "plugin:pathed:deep", url: url("deep").url },
        { plugin: "tickets", server: "plugin:tickets:api", url: url("tickets").url },
      ]);
    });
  }

  test("only enabled plugins: off in the account's settings, and off or on again in the repository's when a folder is given", async () => {
    const main = repo();
    const wt = worktree(main);
    const { harness, dir } = account();
    for (const id of ["one", "two", "three"]) install(dir, `${id}@market`, { ".mcp.json": { s: url(id) } });
    put(path.join(dir, "settings.json"), { enabledPlugins: { "one@market": true, "two@market": false } });
    const plugins = async (cwd?: string) => (await read.readPluginServersOnDisk(harness, cwd)).map((r) => r.plugin).sort();
    expect(await plugins()).toEqual(["one", "three"]);
    put(path.join(wt, ".claude", "settings.json"), { enabledPlugins: { "one@market": false, "two@market": true } });
    expect(await plugins(wt)).toEqual(["three", "two"]);
    put(path.join(main, ".claude", "settings.local.json"), { enabledPlugins: { "three@market": false } });
    expect(await plugins(wt)).toEqual(["two"]);
    expect(await plugins()).toEqual(["one", "three"]);
  });

  test("in a sub-folder: the project's file is the folder's own, and its own local file is read under the main checkout's", async () => {
    const main = repo();
    const sub = path.join(main, "pkg");
    mkdirSync(sub);
    const { harness, dir } = account();
    for (const id of ["one", "two"]) install(dir, `${id}@market`, { ".mcp.json": { s: url(id) } });
    const plugins = async () => (await read.readPluginServersOnDisk(harness, sub)).map((r) => r.plugin).sort();
    // Claude reads the project's file of the working folder, not of the repository's top.
    put(path.join(main, ".claude", "settings.json"), { enabledPlugins: { "one@market": false } });
    expect(await plugins()).toEqual(["one", "two"]);
    put(path.join(sub, ".claude", "settings.json"), { enabledPlugins: { "two@market": false } });
    expect(await plugins()).toEqual(["one"]);
    put(path.join(sub, ".claude", "settings.local.json"), { enabledPlugins: { "two@market": true } });
    expect(await plugins()).toEqual(["one", "two"]);
    // The main checkout's local file is where Claude keeps "Only me": it is read over the folder's own.
    put(path.join(main, ".claude", "settings.local.json"), { enabledPlugins: { "two@market": false } });
    expect(await plugins()).toEqual(["one"]);
  });

  test("a plugin installed for one repository counts in that repository and its worktrees only", async () => {
    const main = repo();
    const wt = worktree(main);
    const { harness, dir } = account();
    install(dir, "local@market", { ".mcp.json": { s: url("here") } }, { scope: "project", projectPath: main });
    expect(await read.readPluginServersOnDisk(harness)).toEqual([]);
    expect(await read.readPluginServersOnDisk(harness, repo())).toEqual([]);
    for (const cwd of [main, wt]) expect((await read.readPluginServersOnDisk(harness, cwd)).map((r) => r.server)).toEqual(["plugin:local:s"]);
  });

  test("the lowest layer is .claude.json: off there, and on again in the account's settings", async () => {
    const { harness, dir } = account();
    for (const id of ["one", "two", "three"]) install(dir, `${id}@market`, { ".mcp.json": { s: url(id) } });
    put(path.join(dir, ".claude.json"), { enabledPlugins: { "one@market": false, "two@market": false } });
    // Only true and false are an answer: anything else leaves the layer below in force.
    put(path.join(dir, "settings.json"), { enabledPlugins: { "one@market": "yes", "two@market": true } });
    expect((await read.readPluginServersOnDisk(harness)).map((r) => r.plugin).sort()).toEqual(["three", "two"]);
  });

  test("of several records the narrowest counts: local, then project, then the user's, whatever their order", async () => {
    const main = repo();
    const { harness, dir } = account();
    const at = (name: string) => path.join(dir, "plugins", "cache", name);
    const add = (scope: string, projectPath?: string) =>
      install(dir, "multi@market", { ".mcp.json": { [scope]: url(scope) } }, { scope, ...(projectPath ? { projectPath } : {}) }, at(`${scope}-${path.basename(projectPath ?? "")}`));
    const servers = async (cwd?: string) => (await read.readPluginServersOnDisk(harness, cwd)).map((r) => r.server);
    add("user");
    add("project", main);
    expect(await servers(main)).toEqual(["plugin:multi:project"]);
    add("local", main);
    expect(await servers(main)).toEqual(["plugin:multi:local"]);
    expect(await servers(repo())).toEqual(["plugin:multi:user"]);
    expect(await servers()).toEqual(["plugin:multi:user"]);
  });

  test("a bare repository: plugin records name the bare folder, settings come from the worktree only", async () => {
    const main = bareRepo(true);
    const wt = worktree(main);
    const { harness, dir } = account();
    install(dir, "kept@market", { ".mcp.json": { s: url("kept") } }, { scope: "local", projectPath: main });
    put(path.join(main, ".claude", "settings.local.json"), { enabledPlugins: { "kept@market": false } });
    const plugins = async () => (await read.readPluginServersOnDisk(harness, wt)).map((r) => r.plugin);
    expect(await plugins()).toEqual(["kept"]);
    put(path.join(wt, ".claude", "settings.local.json"), { enabledPlugins: { "kept@market": false } });
    expect(await plugins()).toEqual([]);
  });

  test("a linked `plugins/` folder is read by the disclaimed child, never in-process", async () => {
    const { harness, dir } = account();
    const real = fresh("linked-plugins");
    symlinkSync(real, path.join(dir, "plugins"));
    const at = install(dir, "dev@market", { ".mcp.json": { mcpServers: { dev: url("dev") } } });
    const lines = disclaimWith();
    expect((await read.readPluginServersOnDisk(harness)).map((r) => r.server)).toEqual(["plugin:dev:dev"]);
    expect(lines().some((l) => l.includes(path.join(real, path.relative(path.join(dir, "plugins"), at), ".mcp.json")))).toBe(true);
  });

  test("a plugin's files stay inside its folder, are read without following a link, and have a size limit", async () => {
    const { harness, dir } = account();
    const secret = put(path.join(fresh("outside"), "servers.json"), { mcpServers: { leaked: url("leaked") } });
    const up = install(dir, "up@market", {});
    put(path.join(up, ".claude-plugin", "plugin.json"), { mcpServers: path.relative(up, secret) });
    const abs = install(dir, "abs@market", {});
    put(path.join(abs, ".claude-plugin", "plugin.json"), { mcpServers: secret });
    const link = install(dir, "link@market", { "readme.md": "x" });
    symlinkSync(secret, path.join(link, ".mcp.json"));
    const linkedDir = install(dir, "linkdir@market", { ".claude-plugin/plugin.json": { mcpServers: "./conf/servers.json" } });
    symlinkSync(path.dirname(secret), path.join(linkedDir, "conf"));
    install(dir, "big@market", { ".mcp.json": { mcpServers: { big: url("big") }, pad: "x".repeat(1024 * 1024) } });
    install(dir, "good@market", { ".mcp.json": { mcpServers: { ok: url("good") } } });
    expect((await read.readPluginServersOnDisk(harness)).map((r) => r.server)).toEqual(["plugin:good:ok"]);
  });

  test("a plugin folder outside the account, or linked into it, is read like a task's folder and confined to its real folder", async () => {
    const { harness, dir } = account();
    const outside = fresh("dev-plugin");
    const secret = put(path.join(fresh("outside"), "servers.json"), { mcpServers: { leaked: url("leaked") } });
    install(dir, "dev@market", { ".mcp.json": { mcpServers: { dev: url("dev") } }, ".claude-plugin/plugin.json": { mcpServers: "./link.json" } }, { scope: "user" }, outside);
    symlinkSync(secret, path.join(outside, "link.json"));
    const target = fresh("linked-plugin");
    put(path.join(target, ".mcp.json"), { mcpServers: { linked: url("linked") } });
    const linkPath = path.join(dir, "plugins", "cache", "linked");
    mkdirSync(path.dirname(linkPath), { recursive: true });
    symlinkSync(target, linkPath);
    install(dir, "linked@market", {}, { scope: "user" }, linkPath);
    const lines = disclaimWith();
    expect(sorted(await read.readPluginServersOnDisk(harness)).map((r) => r.server)).toEqual(["plugin:dev:dev", "plugin:linked:linked"]);
    expect(lines().some((l) => l.includes(path.join(outside, ".mcp.json")))).toBe(true);
  });

  test("no record, a broken one and a missing folder give no rows and no error", async () => {
    const { harness, dir } = account();
    expect(await read.readPluginServersOnDisk(harness)).toEqual([]);
    put(path.join(dir, "plugins", "installed_plugins.json"), { plugins: { "a@m": "x", "b@m": [{ scope: "user" }], "c@m": [{ scope: "user", installPath: "relative" }], "d@m": [{ scope: "user", installPath: path.join(dir, "plugins", "gone") }] } });
    expect(await read.readPluginServersOnDisk(harness)).toEqual([]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("readStoredServer", () => {
  const entry = (secret: string) => ({ type: "http", url: "https://acme.example.invalid/mcp?key=k-1", headers: { Authorization: `Bearer ${secret}` } });

  test("each scope from its own place, secrets included", async () => {
    const main = repo();
    const wt = worktree(main);
    const { harness, dir } = account();
    put(path.join(dir, ".claude.json"), { mcpServers: { acme: entry("user-secret") }, projects: { [main]: { mcpServers: { acme: entry("local-secret") } } } });
    put(path.join(wt, ".mcp.json"), { mcpServers: { acme: entry("project-secret") } });
    put(path.join(main, ".mcp.json"), { mcpServers: { acme: entry("not-the-worktree") } });
    expect(await read.readStoredServer(harness, "user", "acme")).toEqual(entry("user-secret"));
    expect(await read.readStoredServer(harness, "local", "acme", wt)).toEqual(entry("local-secret"));
    expect(await read.readStoredServer(harness, "project", "acme", wt)).toEqual(entry("project-secret"));
  });

  test("a local server stored under the folder itself is found too, also through a link", async () => {
    const plain = fresh("plain");
    const link = path.join(fresh("link"), "to-plain");
    symlinkSync(plain, link);
    const { harness, dir } = account();
    put(path.join(dir, ".claude.json"), { projects: { [plain]: { mcpServers: { acme: entry("s") } } } });
    expect(await read.readStoredServer(harness, "local", "acme", plain)).toEqual(entry("s"));
    expect(await read.readStoredServer(harness, "local", "acme", link)).toEqual(entry("s"));
  });

  test("null for a name, a scope or a file that is not there", async () => {
    const main = repo();
    const { harness, dir } = account();
    expect(await read.readStoredServer(harness, "user", "acme")).toBeNull();
    put(path.join(dir, ".claude.json"), { mcpServers: { acme: entry("s") } });
    expect(await read.readStoredServer(harness, "user", "constructor")).toBeNull();
    expect(await read.readStoredServer(harness, "local", "acme", main)).toBeNull();
    expect(await read.readStoredServer(harness, "project", "acme", main)).toBeNull();
    expect(await read.readStoredServer(harness, "local", "acme")).toBeNull();
    expect(await read.readStoredServer(harness, "managed", "acme", main)).toBeNull();
  });

  test("a file that is there and cannot be read is an error, never 'no such server', and the error shows nothing of it", async () => {
    const { harness, dir } = account();
    put(path.join(dir, ".claude.json"), '{"mcpServers": {"acme": {"headers": {"Authorization": "Bearer hidden-1"}}');
    const failed = await read.readStoredServer(harness, "user", "acme").then(() => null, (e: unknown) => e);
    expect(failed).toBeInstanceOf(ExtError);
    expect(failed).toMatchObject({ code: "ext-settings-unparsable", extra: { path: path.join(dir, ".claude.json") } });
    expect((failed as Error).message).not.toContain("hidden-1");
    disclaimWith(true);
    put(path.join(dir, ".claude.json"), { mcpServers: { acme: entry("s") } });
    expect(await rejectionMessage(read.readStoredServer(harness, "user", "acme"))).toContain("could not be read");
  });

  test("the default account's .claude.json is beside its config folder when no folder is set", async () => {
    const saved = process.env.CLAUDE_CONFIG_DIR;
    const home = fresh("home");
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      put(path.join(home, ".claude.json"), { mcpServers: { acme: entry("home") } });
      const harness = { id: "claude-code", kind: "claude-code", label: "Claude", env: { HOME: home } } as unknown as Harness;
      expect(await read.readStoredServer(harness, "user", "acme")).toEqual(entry("home"));
    } finally {
      process.env.CLAUDE_CONFIG_DIR = saved;
    }
  });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("the working folder is resolved by task-dir-fs, not here", async () => {
  // A positive control of the fixtures: ROOT is a real path, so the folders compared above are exact.
  expect(await taskDirRealpath(ROOT)).toBe(ROOT);
  expect(readFileSync(path.join(import.meta.dir, "config-read.ts"), "utf8")).not.toMatch(/from "node:fs(\/promises)?"/);
});

describe("settingsLayers", () => {
  test("weakest first: the project's file, the folder's own local file, then the one Claude keeps \"Only me\" in", () => {
    expect(settingsLayers({ project: "p", ownLocal: "own", local: "main" })).toEqual(["p", "own", "main"]);
    expect(settingsLayers({ project: "p", ownLocal: null, local: "p-local" })).toEqual(["p", "p-local"]);
    expect(settingsLayers({ project: "same", ownLocal: null, local: "same" })).toEqual(["same"]);
  });
});
