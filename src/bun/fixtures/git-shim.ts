/**
 * A `git` first on PATH, for tests of what Agetor does when git fails: it runs the real one until `say` tells it to fail. macOS
 * makes the real one fail so outside a request of the app, for a protected folder or an external volume
 * (docs/architecture/security.md); no test can ask macOS for that.
 */

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { coreSpawnSync } from "../core-spawn.ts";

const REFUSED = "fatal: Unable to read current working directory: Operation not permitted";
const fails = (text: string): string => `echo "${text}" >&2; exit 128`;

/** What it does instead of answering. The two questions of a lookup are `worktree list` and `rev-parse`. */
const MODES = {
  /** macOS refuses the folder itself. */
  refused: fails(REFUSED),
  /** macOS refuses the repository's files, in the words git has for a folder with no repository. */
  generic: fails("fatal: not a git repository (or any of the parent directories): .git"),
  /** The same for a worktree, whose `.git` names the repository's folder. */
  "null-gitfile": fails("fatal: not a git repository: (null)"),
  /** The same from git 2.56 on, which names the cause. */
  "invalid-gitfile": fails("fatal: gitfile does not point to a valid repository: .git"),
  hangs: "exec sleep 60",
  "no-list": `[ "$1" = worktree ] && { ${fails(REFUSED)}; }`,
  /** The list with `-z` fails, and one without it would answer. */
  "no-z-list": `case " $* " in *" worktree list "*" -z "*) ${fails(REFUSED)};; esac`,
  "no-top": `[ "$1" = rev-parse ] && { ${fails(REFUSED)}; }`,
  crashes: "kill -9 $$",
  /** macOS without the command line tools: the stub in /usr/bin runs no git at all. */
  "no-tools": 'echo "xcode-select: note: No developer tools were found, requesting install." >&2; exit 1',
  /**
   * git before 2.25: its `worktree list` has no `-z` (until 2.36), and `--show-toplevel` prints nothing where there is no work tree.
   * In a folder with no repository it says that first.
   */
  old: `[ "$2" = --show-toplevel ] && [ "$("$REAL" rev-parse --is-inside-work-tree 2>/dev/null)" = false ] && exit 0; case " $* " in *" worktree list "*" -z "*) "$REAL" rev-parse 2>/dev/null && { echo "error: unknown switch \\\`z'" >&2; exit 129; };; esac`,
  /** Runs the shell script given with it, and then answers: what another program does while git is asked. */
  meanwhile: 'sh "$(sed -n 2p "$0.says")"',
  /** Ends with the words given with it. */
  "fails-with": 'sed -n 2p "$0.says" >&2; exit 128',
  "another-owner": "export GIT_TEST_ASSUME_DIFFERENT_OWNER=1",
  /** The folder given with it is where a file system starts. */
  mount: 'echo "fatal: not a git repository (or any parent up to mount point $(sed -n 2p "$0.says"))" >&2; echo "Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set)." >&2; exit 128',
} as const;
export type GitSays = keyof typeof MODES | "answers";

export interface PlantedGit {
  /** `more`: what the mode is given, a path or a line. */
  say(mode: GitSays, more?: string): void;
  /** The real git, for a test's own repositories. Throws with what it said when it fails. */
  run(args: string[], cwd: string): void;
  unplant(): void;
}

export function plantGit(dir: string): PlantedGit {
  const real = Bun.which("git");
  if (!real) throw new Error("no git on PATH");
  const before = process.env.PATH;
  const bin = path.join(dir, "git");
  mkdirSync(dir, { recursive: true });
  const say = (mode: GitSays, more = ""): void => writeFileSync(`${bin}.says`, `${mode}\n${more}\n`);
  say("answers");
  const cases = Object.entries(MODES).map(([mode, does]) => `  ${mode}) ${does};;`).join("\n");
  writeFileSync(bin, `#!/bin/sh\nREAL="${real}"\ncase "$(head -n 1 "$0.says")" in\n${cases}\nesac\nexec "${real}" "$@"\n`);
  chmodSync(bin, 0o755);
  process.env.PATH = `${dir}${path.delimiter}${before}`;
  return {
    say,
    run(args, cwd) {
      const res = coreSpawnSync(real, args, { cwd, stdio: ["ignore", "ignore", "pipe"] });
      if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.error?.message ?? res.stderr.toString()}`);
    },
    unplant: () => void (process.env.PATH = before),
  };
}
