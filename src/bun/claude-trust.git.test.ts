/**
 * What git says of a folder, and what `lookupRepoRoots` makes of it: a repository, certainly none (and why), or `unknown`. The
 * first table is the real git on real folders. The second is a git that fails, as macOS makes it fail outside a request of the
 * app, through a stand-in that is first on PATH: it answers like the real one until it is told otherwise.
 *
 * Measured with git 2.54, LC_ALL=C; `list` is `git worktree list --porcelain -z`, `top` is `git rev-parse --show-toplevel`, and
 * a failure exits 128 with one `fatal:` line:
 *
 *   outside a repository                            both: not a git repository (or any of the parent directories): .git
 *   an empty .git, no HEAD, junk in HEAD, no objects,
 *     a .git linked to nothing                      both: the same words
 *   .git or its HEAD not readable (also by macOS)   both: the same words, so only the files tell the two apart
 *   a gitfile to nothing, or to no repository       both: not a git repository: (null)
 *                                                   (2.56 on: gitfile does not point to a valid repository: <path>)
 *   a gitfile to a repository that is not readable  both: the same words
 *   junk in a gitfile                               both: invalid gitfile format: <file>
 *   a broken config                                 both: bad config line 1 in file .git/config
 *   a repository of a later version                 both: Expected git repo version <= 1, found 99
 *   another user's repository                       both: detected dubious ownership in repository at '<dir>'
 *   a config that is not readable                   both: unable to access '.git/config': Permission denied
 *   a folder macOS refuses to git                   both: Unable to read current working directory: Operation not permitted
 *   a bare repository, the inside of a .git         list answers; top: this operation must be run in a work tree
 *   a submodule, a .git that names another one      both answer, and the top is none of the listed worktrees
 *   git before 2.36, in a repository                list: error: unknown switch `z', exit 129, usage
 *   macOS without the command line tools            both: exit 1, no git at all
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { plantGit, type PlantedGit } from "./fixtures/git-shim.ts";
import { IS_WINDOWS } from "./platform.ts";
import { rmTestRoot, snapshotTestEnv } from "./test-data-dir.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "AGETOR_DISCLAIM_BIN", "HOME", "PATH"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-git-says-")));
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
process.env.HOME = path.join(ROOT, "home");
mkdirSync(process.env.HOME, { recursive: true });

const ct = await import("./claude-trust.ts");
const { lookupRepoRoots, resolveRepoKey, resolveTrustKey } = ct;

let shim: PlantedGit;
let seq = 0;
const fresh = (name: string): string => {
  const dir = path.join(ROOT, `${name}-${(seq += 1)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
// No automatic maintenance: a commit of a newer git starts it in the background, and its lock in .git/objects came and went while
// a case below took that folder away (ENOENT on CI, with git 2.56).
const git = (args: string[], cwd: string): void =>
  shim.run(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "protocol.file.allow=always", "-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args], cwd);
function repo(name = "repo"): string {
  const dir = fresh(name);
  git(["init", "-q", "-b", "main"], dir);
  git(["commit", "-q", "--allow-empty", "-m", "first"], dir);
  return dir;
}
function worktree(main: string): string {
  const dir = path.join(fresh("trees"), "tree");
  git(["worktree", "add", "-q", "-b", `w${(seq += 1)}`, dir], main);
  return dir;
}

const locked: string[] = [];
/** Not readable any more, as a file macOS protects is not. */
const lock = (p: string): void => {
  chmodSync(p, 0o000);
  locked.push(p);
};

if (!IS_WINDOWS) shim = plantGit(path.join(ROOT, "bin"));
beforeEach(() => shim?.say("answers"));
afterEach(() => {
  for (const p of locked.splice(0)) chmodSync(p, 0o700);
  rmSync(path.join(process.env.HOME!, ".gitconfig"), { force: true });
  ct.__testing.setLookupTimeoutMs(null);
});
afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, path.join(ROOT, "data"));
});

/** A folder with a `.git` written by hand. */
function withDotGit(write: (dotGit: string) => void): string {
  const dir = fresh("hand");
  write(path.join(dir, ".git"));
  return dir;
}
const gitFile = (text: string): string => withDotGit((f) => writeFileSync(f, text));
const inRepo = (change: (dotGit: string) => void): string => {
  const dir = repo();
  change(path.join(dir, ".git"));
  return dir;
};

describe.skipIf(IS_WINDOWS)("the real git", () => {
  const cases: [string, () => string | [string, unknown], unknown][] = [
    ["a plain checkout", () => { const d = repo(); return [d, { top: d, main: d, bare: false }]; }, null],
    ["a sub-folder", () => { const d = repo(); mkdirSync(path.join(d, "a")); return [path.join(d, "a"), { top: d, main: d, bare: false }]; }, null],
    ["a worktree", () => { const d = repo(); const t = worktree(d); return [t, { top: t, main: d, bare: false }]; }, null],
    ["a folder outside a repository", () => fresh("plain"), "outside"],
    ["a submodule", () => { const d = repo(); git(["submodule", "add", "-q", repo("lib"), "lib"], d); return path.join(d, "lib"); }, "elsewhere"],
    ["a .git that names another repository", () => gitFile(`gitdir: ${path.join(repo(), ".git")}\n`), "elsewhere"],
    ["a bare repository", () => { const d = path.join(fresh("bare"), "b.git"); git(["clone", "-q", "--bare", repo(), d], ROOT); return d; }, "elsewhere"],
    ["the inside of a .git", () => path.join(repo(), ".git"), "elsewhere"],
    ["a gitfile to nothing", () => gitFile("gitdir: /nowhere/at/all\n"), "broken"],
    ["a gitfile to a folder that is no repository", () => gitFile(`gitdir: ${fresh("empty")}\n`), "broken"],
    ["a worktree whose repository forgot it", () => { const d = repo(); const t = worktree(d); rmSync(path.join(d, ".git", "worktrees"), { recursive: true }); return t; }, "broken"],
    ["junk in a gitfile", () => gitFile("junk\n"), "broken"],
    ["an empty gitfile", () => gitFile(""), "broken"],
    ["an empty .git", () => withDotGit((f) => mkdirSync(f)), "broken"],
    ["a .git linked to nothing", () => withDotGit((f) => symlinkSync("/nowhere/at/all", f)), "broken"],
    ["no HEAD", () => inRepo((g) => rmSync(path.join(g, "HEAD"))), "broken"],
    ["junk in HEAD", () => inRepo((g) => writeFileSync(path.join(g, "HEAD"), "not a ref\n")), "broken"],
    ["no objects", () => inRepo((g) => rmSync(path.join(g, "objects"), { recursive: true })), "broken"],
    ["a broken config", () => inRepo((g) => writeFileSync(path.join(g, "config"), "[core\n")), "broken"],
    ["a repository of a later version", () => inRepo((g) => writeFileSync(path.join(g, "config"), "[core]\n\trepositoryformatversion = 99\n")), "broken"],
    ["a sub-folder of a broken one", () => { const d = withDotGit((f) => mkdirSync(f)); mkdirSync(path.join(d, "a")); return path.join(d, "a"); }, "broken"],
    // git says the same of these as of a folder outside a repository, or of a broken one: the files are there, and not readable.
    ["a HEAD that is not readable", () => inRepo((g) => lock(path.join(g, "HEAD"))), "unknown"],
    ["a .git that is not readable", () => inRepo(lock), "unknown"],
    ["a config that is not readable", () => inRepo((g) => lock(path.join(g, "config"))), "unknown"],
    ["a worktree of a repository that is not readable", () => { const d = repo(); const t = worktree(d); lock(path.join(d, ".git")); return t; }, "unknown"],
    ["a broken .git below one that is not readable", () => { const d = inRepo((g) => lock(path.join(g, "HEAD"))); mkdirSync(path.join(d, "a", ".git"), { recursive: true }); return path.join(d, "a"); }, "unknown"],
    ["a folder that is gone", () => path.join(ROOT, "gone"), "unknown"],
  ];
  for (const [name, make, expected] of cases) {
    test(`${name}: ${typeof expected === "string" ? expected : "the repository"}`, async () => {
      const made = make();
      const [dir, want] = typeof made === "string" ? [made, expected] : made;
      expect(await lookupRepoRoots(dir)).toEqual(want as never);
    });
  }

  test("a .git of another user's: broken, for git itself says why", async () => {
    const dir = repo();
    shim.say("another-owner");
    expect(await lookupRepoRoots(dir)).toBe("broken");
  });

  test("a broken configuration of the user's own says nothing about a repository that is there, and a folder with none has none", async () => {
    const [inOne, outside] = [repo(), fresh("plain")];
    writeFileSync(path.join(process.env.HOME!, ".gitconfig"), "[core\n");
    expect([await lookupRepoRoots(inOne), await lookupRepoRoots(outside)]).toEqual(["unknown", "outside"]);
  });
});

describe.skipIf(IS_WINDOWS)("a git that fails says nothing about a repository that is there", () => {
  for (const how of ["refused", "generic", "null-gitfile", "invalid-gitfile", "hangs", "no-list", "no-top", "crashes", "no-tools"] as const) {
    test(how, async () => {
      const main = repo();
      const tree = worktree(main);
      if (how === "hangs") ct.__testing.setLookupTimeoutMs(300);
      shim.say(how);
      expect(await lookupRepoRoots(main)).toBe("unknown");
      expect(await lookupRepoRoots(tree)).toBe("unknown");
      // The folder Claude files state under is then not known, and the trust question names exactly this folder.
      expect(await resolveRepoKey(tree)).toBeNull();
      expect(await resolveTrustKey(tree)).toBe(tree);
      shim.say("answers");
      expect(await resolveRepoKey(tree)).toBe(main);
    });
  }

  test("a git that cannot start at all", async () => {
    const main = repo();
    const PATH = process.env.PATH;
    process.env.PATH = fresh("no-bin");
    try {
      expect(await lookupRepoRoots(main)).toBe("unknown");
    } finally {
      process.env.PATH = PATH;
    }
  });

  test("its two commands that name two causes", async () => {
    const broken = withDotGit((f) => mkdirSync(f));
    expect(await lookupRepoRoots(broken)).toBe("broken");
    shim.say("no-list");
    expect(await lookupRepoRoots(broken)).toBe("unknown");
    shim.say("answers");
    const junk = gitFile("junk\n");
    expect(await lookupRepoRoots(junk)).toBe("broken");
    shim.say("no-list");
    expect(await lookupRepoRoots(junk)).toBe("unknown");
  });

  test("a bare repository, where only one of its two commands could look: no .git is in it, and it is no plain folder", async () => {
    const bare = path.join(fresh("bare"), "b.git");
    git(["clone", "-q", "--bare", repo(), bare], ROOT);
    for (const mode of ["no-list", "no-top"] as const) {
      shim.say(mode);
      expect([mode, await lookupRepoRoots(bare)]).toEqual([mode, "unknown"]);
    }
  });

  test("where git stops at a mount point, a .git above it is not looked at", async () => {
    const above = withDotGit((f) => mkdirSync(f));
    const volume = path.join(above, "volume");
    mkdirSync(path.join(volume, "a"), { recursive: true });
    shim.say("mount", volume);
    expect(await lookupRepoRoots(path.join(volume, "a"))).toBe("outside");
  });
});

describe.skipIf(IS_WINDOWS)("a git that cannot run, where no folder holds a .git", () => {
  const plain = (): [string, string] => {
    const dir = fresh("plain");
    const link = path.join(fresh("links"), "to-plain");
    symlinkSync(dir, link);
    return [dir, link];
  };
  const both = async (): Promise<unknown[]> => {
    const [dir, link] = plain();
    return [await lookupRepoRoots(dir), await lookupRepoRoots(link), await resolveRepoKey(link) === dir];
  };
  for (const how of ["no-tools", "refused", "crashes", "hangs", "no-list", "no-top"] as const) {
    test(`${how}: outside, also through a link`, async () => {
      if (how === "hangs") ct.__testing.setLookupTimeoutMs(300);
      shim.say(how);
      expect(await both()).toEqual(["outside", "outside", true]);
    });
  }

  test("not installed: outside; a repository and a worktree of one stay unknown, also through a link", async () => {
    const main = repo();
    const tree = worktree(main);
    const link = path.join(fresh("links"), "to-tree");
    symlinkSync(tree, link);
    const PATH = process.env.PATH;
    process.env.PATH = fresh("no-bin");
    try {
      expect(await both()).toEqual(["outside", "outside", true]);
      expect([await lookupRepoRoots(main), await lookupRepoRoots(tree), await lookupRepoRoots(link)]).toEqual(["unknown", "unknown", "unknown"]);
    } finally {
      process.env.PATH = PATH;
    }
  });

  test("a folder where nobody may look is not one with no .git", async () => {
    const dir = fresh("closed");
    mkdirSync(path.join(dir, "a"));
    expect(await ct.__testing.dotGitsUpFrom(path.join(dir, "a"), null)).toEqual([]);
    writeFileSync(path.join(dir, ".git"), "x");
    expect(await ct.__testing.dotGitsUpFrom(path.join(dir, "a"), null)).toEqual([path.join(dir, ".git")]);
    expect(await ct.__testing.dotGitsUpFrom(path.join(dir, "a"), path.join(dir, "a"))).toEqual([]);
    lock(dir);
    expect(await ct.__testing.dotGitsUpFrom(path.join(dir, "a"), null)).toBeNull();
  });
});

describe.skipIf(IS_WINDOWS)("git before 2.36, which has no `worktree list -z`", () => {
  test("a checkout, a sub-folder, a worktree, a bare repository's worktree and a folder with none are told as by a newer one", async () => {
    const main = repo("with space");
    mkdirSync(path.join(main, "a"));
    const tree = worktree(main);
    const bare = path.join(fresh("bare"), "b.git");
    git(["clone", "-q", "--bare", main, bare], ROOT);
    const ofBare = worktree(bare);
    git(["worktree", "lock", "--reason", "one\n\nworktree /else/where", tree], main);
    shim.say("old");
    expect(await lookupRepoRoots(main)).toEqual({ top: main, main, bare: false });
    expect(await lookupRepoRoots(path.join(main, "a"))).toEqual({ top: main, main, bare: false });
    expect(await lookupRepoRoots(tree)).toEqual({ top: tree, main, bare: false });
    expect(await lookupRepoRoots(ofBare)).toEqual({ top: ofBare, main: bare, bare: true });
    expect(await lookupRepoRoots(fresh("plain"))).toBe("outside");
    expect(await lookupRepoRoots(gitFile(`gitdir: ${path.join(main, ".git")}\n`))).toBe("elsewhere");
  });

  test("only a git that does not know the switch is asked without it", async () => {
    const main = repo();
    shim.say("no-z-list");
    expect(await lookupRepoRoots(main)).toBe("unknown");
  });

  test("the words of an older one name the same causes", async () => {
    const broken = withDotGit((f) => mkdirSync(f));
    const anothers = repo();
    shim.say("fails-with", "fatal: Not a git repository (or any of the parent directories): .git");
    expect(await lookupRepoRoots(broken)).toBe("broken");
    expect(await lookupRepoRoots(anothers)).toBe("unknown");
    shim.say("fails-with", `fatal: unsafe repository ('${anothers}' is owned by someone else)`);
    expect(await lookupRepoRoots(anothers)).toBe("broken");
  });

  test("inside a .git or a bare repository, where one before 2.25 prints no top level: never the folder Agetor runs in", async () => {
    const main = repo();
    const bare = path.join(fresh("bare"), "b.git");
    git(["clone", "-q", "--bare", main, bare], ROOT);
    const cwd = process.cwd();
    shim.say("old");
    process.chdir(main);
    try {
      expect(await lookupRepoRoots(path.join(main, ".git"))).toBe("elsewhere");
      expect(await lookupRepoRoots(bare)).toBe("elsewhere");
    } finally {
      process.chdir(cwd);
    }
  });

  test("a path with a line break cannot be told from the lines around it: unknown, never the repository it spells", async () => {
    const trusted = repo("trusted");
    const named = (below: string): string => {
      mkdirSync(path.join(path.dirname(trusted), path.dirname(below)), { recursive: true });
      const dir = path.join(path.dirname(trusted), below);
      git(["init", "-q", "-b", "main", dir], ROOT);
      git(["commit", "-q", "--allow-empty", "-m", "first"], dir);
      return dir;
    };
    const [plain, spelled] = [named("two\nlines"), named(`${path.basename(trusted)}\nHEAD 0123456789\ndetached`)];
    const [tree, odd] = [worktree(spelled), path.join(fresh("trees"), "odd\ntree")];
    git(["worktree", "add", "-q", "--detach", odd], trusted);
    for (const [dir, main] of [[plain, plain], [spelled, spelled], [tree, spelled], [odd, trusted]] as const) {
      shim.say("answers");
      expect(await lookupRepoRoots(dir)).toMatchObject({ main });
      shim.say("old");
      expect([dir, await lookupRepoRoots(dir)]).toEqual([dir, "unknown"]);
    }
    expect(await lookupRepoRoots(trusted)).toMatchObject({ main: trusted });
  });
});

describe.skipIf(process.platform !== "darwin")("a folder that could not be looked at, where git finds no repository", () => {
  /** A helper that fails for the one command that holds `what`, as a probe does that timed out or could not start. */
  const failing = (what: string): void => {
    const bin = path.join(fresh("helper"), "disclaim");
    writeFileSync(bin, `#!/bin/sh\ncase "$*" in *'${what}'*) exit 1;; esac\nexec "$@"\n`, { mode: 0o755 });
    process.env.AGETOR_DISCLAIM_BIN = bin;
  };
  afterEach(() => {
    delete process.env.AGETOR_DISCLAIM_BIN;
  });

  test("a .git that may be there, whether git said so or could not run", async () => {
    const plain = fresh("plain");
    for (const how of ["answers", "no-tools"] as const) {
      shim.say(how);
      failing("nothing it runs");
      expect(await lookupRepoRoots(plain)).toBe("outside");
      failing(path.join(plain, ".git"));
      expect(await lookupRepoRoots(plain)).toBe("unknown");
    }
  });

  test("its real path", async () => {
    const plain = fresh("plain");
    failing("pwd -P");
    expect(await lookupRepoRoots(plain)).toBe("unknown");
  });
});
