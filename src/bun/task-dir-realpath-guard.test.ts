import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

// Guard for the disclaim rule (CLAUDE.md, "Agent-writable files are read with the no-follow helpers"): while the
// disclaim switch is on, the core never reads, stats or writes inside a task's directory in its own process. A
// `realpath` of a task's directory is such a stat: the core would make it under its own macOS identity, on a path an
// agent can point anywhere with a symlink. The one place that resolves a task path is `taskDirRealpath`
// (`task-dir-fs.ts`), which runs in a disclaimed child; `claude-session-path.ts` asks it once per launch and remembers
// the answer. This test fails on any other production file that calls `realpath`/`realpathSync` (or names it) unless the
// file is listed below with the reason it resolves something that is not a task's directory.

const ROOT = path.resolve(import.meta.dir, "..", "..");
const SCAN_DIRS = ["src/bun"];

/** Files that may name `realpath`, each with why it never resolves a task's directory in the core's process. */
const ALLOWED: Record<string, string> = {
  "src/bun/task-dir-fs.ts": "the one place that resolves a task path: a disclaimed child, in-process only when the disclaim switch is off",
  "src/bun/project-files.ts": "resolveAtPath is the in-process reference implementation of the `@` resolution; the core calls it only through task-dir-fs, which uses it when the disclaim switch is off",
  "src/bun/claude-trust.ts": "folderRealPath resolves in-process on Windows only, which has no protected folders; everywhere else a child does it",
  "src/bun/worktree.ts": "known debt, older than the SDK work and not from it: gitWritableRoots and the diff prefix compare a task cwd with git's canonical paths (realpathLong), and canonicalCheckoutPath resolves WORKTREES_DIR, the core's own folder; the cwd sites should move to task-dir-fs",
  "src/bun/opencode-server.ts": "checks the core-owned OpenCode server directory under the data folder",
  "src/bun/harness-file-transfer.ts": "canonicalizes harness config roots and homes (account folders), never a task's directory",
  "src/bun/harness-mirror.ts": "resolves the core's data directory and an account home, never a task's directory",
  "src/bun/harness-stacks.ts": "compares account homes of harness stacks",
  "src/bun/harness-discovery.ts": "dedupes Claude config directories (account folders)",
  "src/bun/claude-session-scan.ts": "compares Claude config directories (account folders) with a harness's",
  "src/bun/agent-status.ts": "resolves the agent's own binary path",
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

describe("a task's directory is never resolved in the core's process", () => {
  test("only the listed files name realpath", () => {
    const offenders: string[] = [];
    for (const dir of SCAN_DIRS) {
      for (const file of listSources(dir)) {
        if (file in ALLOWED) continue;
        const hits = realpathHits(readFileSync(path.join(ROOT, file), "utf8"));
        if (hits.length > 0) offenders.push(`${file}:${hits.join(",")}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("every allowed file exists, still names realpath and has a reason", () => {
    for (const [file, reason] of Object.entries(ALLOWED)) {
      expect(reason.length).toBeGreaterThan(20);
      expect(realpathHits(readFileSync(path.join(ROOT, file), "utf8")).length).toBeGreaterThan(0);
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
