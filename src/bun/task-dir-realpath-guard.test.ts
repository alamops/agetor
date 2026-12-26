import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

// Guard for the disclaim rule (CLAUDE.md, "Agent-writable files are read with the no-follow helpers"): while the
// disclaim switch is on, the core never reads, stats or writes inside a task's directory in its own process. A
// `realpath` of a task's directory is such a stat: the core would make it under its own macOS identity, on a path an
// agent can point anywhere with a symlink. The one place that resolves a task path is `taskDirRealpath`
// (`task-dir-fs.ts`), which runs in a disclaimed child. This test fails on any line of a production file that calls
// `realpath`/`realpathSync` (or names it) unless that very line is listed below, under a file with the reason its sites
// resolve something that is not a task's directory. The list is per call site, not per file: a new call in a listed file
// fails too (review N17: two task-folder resolves sat in a file that was allowed as a whole).

const ROOT = path.resolve(import.meta.dir, "..", "..");
const SCAN_DIRS = ["src/bun"];

/** The lines that may name `realpath` (comments removed, trimmed), per file, each file with why none resolves a task's
 *  directory in the core's process. A line that occurs twice is listed twice. */
const ALLOWED: Record<string, { why: string; sites: string[] }> = {
  "src/bun/task-dir-fs.ts": {
    why: "the one place that resolves a task path: a disclaimed child, in-process only when the disclaim switch is off",
    sites: [
      "realpathSync,",
      'rc=$(/bin/realpath -- "$1" 2>/dev/null && echo x) || rc=',
      'ra=$(/bin/realpath -- "$abs" 2>/dev/null && echo x) || { echo N; continue; }',
      'rc=$(/bin/realpath -- "$1" 2>/dev/null && echo x) || { echo N; exit 0; }',
      "return realpathSync.native(p);",
      "real = realpathSync.native(folder);",
    ],
  },
  "src/bun/project-files.ts": {
    why: "resolveAtPath is the in-process reference implementation of the `@` resolution; the core calls it only through task-dir-fs, which uses it when the disclaim switch is off",
    sites: ['import { realpathSync, statSync } from "node:fs";', "const realAbs = realpathSync(abs);", "const realCwd = realpathSync(cwd);"],
  },
  "src/bun/core-spawn.ts": {
    why: "resolves this process's own temp folder to tell a test's stand-in CLI from an installed one (N44), never a task's directory",
    sites: ['import { accessSync, constants, realpathSync, statSync } from "node:fs";', "real = realpathSync(tmp);"],
  },
  "src/bun/devices/agent-device.ts": {
    why: "resolves agent-device's own folder under the data directory, never a task's directory",
    sites: [
      'import { mkdirSync, realpathSync, statSync } from "node:fs";',
      'AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH: path.join(path.dirname(path.dirname(realpathSync(script))), ".tmp", "runner"),',
    ],
  },
  "src/bun/claude-trust.ts": {
    why: "folderRealPath resolves in-process on Windows only, which has no protected folders; everywhere else a child does it",
    sites: ['import { realpathSync } from "node:fs";', "return realpathSync.native(dir);"],
  },
  "src/bun/claude-ext/settings-files.ts": {
    why: "resolves only Claude accounts' own settings folders in-process (~/.claude, the config folders under the data directory); every task path goes through taskDirRealpath, which its dependencies name",
    sites: [
      'import { chmodSync, lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";',
      "return realpathSync.native(abs);",
      "realpath(p: string): Promise<string | null>;",
      "realpath: taskDirRealpath,",
      "const [realMain, realCwd, realHome] = await Promise.all([deps.realpath(roots.main), deps.realpath(cwd), deps.realpath(deps.platform.home)]);",
      "realpath: (p) => (p === worktree ? Promise.resolve(worktree) : deps.realpath(p)),",
    ],
  },
  "src/bun/claude-ext/config-read.ts": {
    why: "passes taskDirRealpath, the disclaimed resolver, to settingsFoldersOf under the name its dependencies use",
    sites: ["realpath: deps.taskDirRealpath,"],
  },
  "src/bun/claude-ext/claude-cli.ts": {
    why: "resolves the worktrees folder itself, the core's own under the data directory, so that a worktree has one key; nothing below it",
    sites: ['import { realpathSync } from "node:fs";', "return realpathSync(given) + folder.slice(given.length);"],
  },
  "src/bun/crew/lead.ts": {
    why: "resolves an orchestrator's own folder, which the core just made under the data directory",
    sites: ['import { mkdirSync, realpathSync, rmSync } from "node:fs";', "await trust.add([realpathSync(folder)], TRUST_SOURCE_RAN_HERE);"],
  },
  "src/bun/worktree.ts": {
    why: "resolves WORKTREES_DIR, the core's own folder under the data directory, and nothing below it",
    sites: [
      'import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";',
      "try { base = realpathSync.native(WORKTREES_DIR); } catch {  }",
    ],
  },
  "src/bun/opencode-server.ts": {
    why: "checks the core-owned OpenCode server directory under the data folder",
    sites: [
      "realpathSync,",
      "const expected = path.join(realpathSync(path.dirname(dir)), path.basename(dir));",
      'if (realpathSync(dir) !== expected) throw new Error("opencode server directory resolves somewhere else");',
    ],
  },
  "src/bun/harness-file-transfer.ts": {
    why: "canonicalizes harness config roots and homes (account folders), never a task's directory",
    sites: ["realpathSync,", "const real = realpathSync(cur);", "const real = realpathSync(home);"],
  },
  "src/bun/harness-mirror.ts": {
    why: "resolves the core's data directory and an account home, never a task's directory",
    sites: ["realpathSync,", "const real = realpathSync(dataDir);", "const real = realpathSync(homes[0]!);"],
  },
  "src/bun/harness-stacks.ts": {
    why: "compares account homes of harness stacks",
    sites: ['import { existsSync, lstatSync, realpathSync } from "node:fs";', "return realpathSync(expanded);"],
  },
  "src/bun/harness-discovery.ts": {
    why: "dedupes Claude config directories (account folders)",
    sites: ['import { readdirSync, realpathSync } from "node:fs";', "try { return realpathSync(p); } catch { return path.resolve(p); }"],
  },
  "src/bun/claude-session-scan.ts": {
    why: "compares Claude config directories (account folders) with a harness's",
    sites: ['import { closeSync, createReadStream, readSync, realpathSync } from "node:fs";', "try { return realpathSync(p); } catch { return path.resolve(p); }"],
  },
  "src/bun/git-helper.ts": {
    why: "compares Apple's trusted /usr/bin/git canonical path to reject a planted git, never a task's directory",
    sites: [
      'import { existsSync, realpathSync } from "node:fs";',
      "return realpathSync(resolvedPath) === realpathSync(TRUSTED_MACOS_GIT_BIN);",
    ],
  },
  "src/bun/browser/find.ts": {
    why: "resolves the Chrome program itself, to leave out one installed as a snap",
    sites: ['import { readFileSync, realpathSync, statSync } from "node:fs";', 'return bin.startsWith("/snap/") || /\\/snap(\\/|$)/.test(realpathSync(bin));'],
  },
  "src/bun/devices/android-sdk.ts": {
    why: "resolves the `adb` or `emulator` program on the PATH, to find the Android SDK it is in",
    sites: ['import { readdirSync, realpathSync, statSync } from "node:fs";', "return bin ? [path.dirname(path.dirname(realpathSync(bin)))] : [];"],
  },
  "src/bun/agent-status.ts": {
    why: "resolves the agent's own binary path",
    sites: ['import { existsSync, realpathSync, statSync } from "node:fs";', "real = realpathSync(binPath);"],
  },
};

function isScanned(name: string): boolean {
  return name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith("-test-util.ts");
}

function listSources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(path.join(ROOT, dir))) {
    const rel = `${dir}/${name}`;
    const abs = path.join(ROOT, rel);
    if (statSync(abs).isDirectory()) {
      if (name === "fixtures") continue; // test stubs, not production code
      out.push(...listSources(rel));
    } else if (isScanned(name)) {
      out.push(rel);
    }
  }
  return out;
}

/** The source with comments blanked, as lines (prose may say "realpath"; only code may match). */
function codeLines(source: string): string[] {
  const out: string[] = [];
  let inBlock = false;
  for (const raw of source.split("\n")) {
    let line = "";
    let i = 0;
    while (i < raw.length) {
      if (inBlock) {
        const end = raw.indexOf("*/", i);
        if (end === -1) i = raw.length;
        else {
          inBlock = false;
          i = end + 2;
        }
        continue;
      }
      if (raw.startsWith("/*", i)) {
        inBlock = true;
        i += 2;
        continue;
      }
      if (raw.startsWith("//", i) && !/[:"'`\\]/.test(raw[i - 1] ?? "")) break;
      line += raw[i];
      i++;
    }
    out.push(line);
  }
  return out;
}

/** `realpath`, `realpathSync`, `realpathSync.native`, `fs.promises.realpath`, a `realpathLong` wrapper: the name alone is a hit. */
const REALPATH = /\brealpath(Sync|Long)?\b/;
/** A string that only names the system tool (`"/bin/realpath"`, a script run in a child) is not an in-process call. */
const TOOL_NAME_ONLY = /["'`][^"'`]*\/realpath\b[^"'`]*["'`]/g;

export function realpathHits(source: string): number[] {
  const hits: number[] = [];
  codeLines(source).forEach((line, i) => {
    if (REALPATH.test(line.replace(TOOL_NAME_ONLY, '""'))) hits.push(i + 1);
  });
  return hits;
}

/** The hits of `source` that are not among `file`'s listed sites (`offenders`, as `file:line: code`), and the listed
 *  sites the source no longer holds (`stale`). Each listed site covers one line. */
export function checkSites(file: string, source: string): { offenders: string[]; stale: string[] } {
  const code = codeLines(source);
  const stale = [...(ALLOWED[file]?.sites ?? [])];
  const offenders: string[] = [];
  for (const line of realpathHits(source)) {
    const text = code[line - 1]!.trim();
    const at = stale.indexOf(text);
    if (at === -1) offenders.push(`${file}:${line}: ${text}`);
    else stale.splice(at, 1);
  }
  return { offenders, stale };
}

const readSource = (file: string): string => readFileSync(path.join(ROOT, file), "utf8");

describe("a task's directory is never resolved in the core's process", () => {
  test("every line that names realpath is a listed call site", () => {
    const offenders: string[] = [];
    for (const dir of SCAN_DIRS) {
      for (const file of listSources(dir)) offenders.push(...checkSites(file, readSource(file)).offenders);
    }
    expect(offenders).toEqual([]);
  });

  test("every listed site is still in its file, and each file has a reason", () => {
    for (const [file, { why, sites }] of Object.entries(ALLOWED)) {
      expect(why.length).toBeGreaterThan(20);
      expect(sites.length).toBeGreaterThan(0);
      expect({ file, stale: checkSites(file, readSource(file)).stale }).toEqual({ file, stale: [] });
    }
  });

  test("a new call in a listed file is reported, a copy of a listed line included", () => {
    for (const [file, { sites }] of Object.entries(ALLOWED)) {
      const source = readSource(file);
      const added = checkSites(file, `${source}\nconst r = realpathSync(task.worktreePath);\n`).offenders;
      expect(added.map((o) => o.slice(o.indexOf(" ") + 1))).toContain("const r = realpathSync(task.worktreePath);");
      const copy = sites.at(-1)!;
      expect(checkSites(file, `${source}\n${copy}\n`).offenders.length).toBeGreaterThan(checkSites(file, source).offenders.length);
    }
  });

  test("the detector flags the code the review found and ignores prose and the tool name", () => {
    const old = `import { existsSync, realpathSync } from "node:fs";\nexport function claudeProjectDirName(cwd: string) {\n  return realpathSync.native(cwd);\n}\n`;
    expect(realpathHits(old)).toEqual([1, 3]);
    expect(realpathHits(`import { realpath } from "node:fs/promises";\nawait realpath(cwd);`)).toEqual([1, 2]);
    expect(realpathHits(`// the realpath of the cwd\n/* realpathSync */\nconst x = 1; // realpath`)).toEqual([]);
    expect(realpathHits(`const s = '/bin/realpath -- "$1"';`)).toEqual([]);
  });

  test("claude-session-path.ts resolves nothing itself and asks task-dir-fs", () => {
    const src = readFileSync(path.join(ROOT, "src/bun/claude-session-path.ts"), "utf8");
    expect(realpathHits(src)).toEqual([]);
    expect(src).toContain("taskDirRealpath");
  });
});
