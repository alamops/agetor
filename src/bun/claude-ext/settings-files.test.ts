/**
 * settings-files.ts: where Claude reads a session's settings (`settingsFoldersOf`), checked against real git repositories of each
 * kind, with the platform and the owners injected where the machine cannot show them.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";

const WIN = process.platform === "win32";
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "XDG_CONFIG_HOME"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-settings-files-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.XDG_CONFIG_HOME = path.join(ROOT, "xdg");
process.env.GIT_CONFIG_GLOBAL = path.join(ROOT, "gitconfig-none");
process.env.GIT_CONFIG_NOSYSTEM = "1";
mkdirSync(process.env.HOME, { recursive: true });

const {
  settingsFoldersOf, realSettingsFoldersDeps, claudeAccountFolders, isAccountSettingsFolder, projectSettingsFile, settingsFileIo,
  dropBackupsOfRemovedAccounts, folderKeyOf, loadBackup, realFolderPath, recordedFolderKey, saveBackup, textHash,
} = await import("./settings-files.ts");
const { makeConfigRead } = await import("./config-read.ts");
type Deps = Parameters<typeof settingsFoldersOf>[2];

afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

function git(args: string[], cwd: string): void {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", "-c", "protocol.file.allow=always", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
}
let n = 0;
function fresh(name: string): string {
  const d = path.join(ROOT, `${name}-${++n}`);
  mkdirSync(d, { recursive: true });
  return d;
}
function repo(): string {
  const d = fresh("repo");
  git(["init"], d);
  git(["commit", "--allow-empty", "-m", "init"], d);
  return d;
}
function worktree(of: string): string {
  const d = path.join(fresh("wt"), "tree");
  git(["worktree", "add", "-b", `t${n}`, d], of);
  return d;
}

const real = (): Deps => realSettingsFoldersDeps(makeConfigRead().resolveRepoRoots);
const at = (cwd: string, worktree: boolean, over: Partial<Deps> = {}) => settingsFoldersOf(cwd, worktree, { ...real(), ...over });

describe.skipIf(WIN)("settingsFoldersOf", () => {
  test("the main checkout, a sub-folder of it, and a worktree", async () => {
    const main = repo();
    expect(await at(main, false)).toEqual({ project: main, local: main, ownLocal: null, localInWorktree: false });
    const sub = path.join(main, "pkg");
    mkdirSync(sub);
    // Claude keeps "Only me" in the main checkout and also reads the folder's own local file under it.
    expect(await at(sub, false)).toEqual({ project: sub, local: main, ownLocal: sub, localInWorktree: false });
    const wt = worktree(main);
    expect(await at(wt, true)).toEqual({ project: wt, local: main, ownLocal: wt, localInWorktree: false });
    const wtSub = path.join(wt, "src");
    mkdirSync(wtSub);
    expect(await at(wtSub, true)).toEqual({ project: wtSub, local: main, ownLocal: wtSub, localInWorktree: false });
  });

  test("a main checkout reached through a link is still the main checkout", async () => {
    const main = repo();
    const via = path.join(fresh("via"), "link");
    symlinkSync(main, via);
    expect(await at(via, false)).toEqual({ project: via, local: via, ownLocal: null, localInWorktree: false });
  });

  test("a repository whose git folder is elsewhere, and a submodule: the main checkout has no .git of its own, so the worktree keeps it", async () => {
    const sep = fresh("sep");
    git(["init", "--separate-git-dir", path.join(ROOT, `sep-${n}.git`)], sep);
    git(["commit", "--allow-empty", "-m", "init"], sep);
    const sepTree = worktree(sep);
    expect(await at(sepTree, true)).toEqual({ project: sepTree, local: sepTree, ownLocal: null, localInWorktree: true });

    const outer = repo();
    git(["submodule", "add", repo(), "sub"], outer);
    const subTree = worktree(path.join(outer, "sub"));
    expect(await at(subTree, true)).toEqual({ project: subTree, local: subTree, ownLocal: null, localInWorktree: true });
  });

  test("Windows, an unknown user, the home folder, a bare repository: the folder keeps it", async () => {
    const main = repo();
    const wt = worktree(main);
    const platform = real().platform;
    const inTree = { project: wt, local: wt, ownLocal: null, localInWorktree: true };
    expect(await at(wt, true, { platform: { ...platform, windows: true } })).toEqual(inTree);
    expect(await at(wt, true, { platform: { ...platform, uid: null } })).toEqual(inTree);
    expect(await at(wt, true, { platform: { ...platform, home: main } })).toEqual(inTree);
    const bare = path.join(fresh("bare"), "r.git");
    git(["init", "--bare", bare], ROOT);
    const seed = repo();
    git(["push", bare, "HEAD:main"], seed);
    const bareTree = worktree(bare);
    expect(await at(bareTree, true)).toEqual({ project: bareTree, local: bareTree, ownLocal: null, localInWorktree: true });
  });

  test("owners: every one must be the user, a missing .claude counts as theirs, and a failed check is unknown", async () => {
    const main = repo();
    const wt = worktree(main);
    const uid = real().platform.uid!;
    const owned = (o: { root: number; git: number | null; claude: number | null } | null) => at(wt, true, { owners: async () => o });
    const inMain = { project: wt, local: main, ownLocal: wt, localInWorktree: false };
    const inTree = { project: wt, local: wt, ownLocal: null, localInWorktree: true };
    expect(await owned({ root: uid, git: uid, claude: null })).toEqual(inMain);
    expect(await owned({ root: uid, git: uid, claude: uid })).toEqual(inMain);
    expect(await owned({ root: uid + 1, git: uid, claude: null })).toEqual(inTree);
    expect(await owned({ root: uid, git: null, claude: null })).toEqual(inTree);
    expect(await owned({ root: uid, git: uid, claude: uid + 1 })).toEqual(inTree);
    expect(await owned(null)).toEqual({ project: wt, local: null, ownLocal: null, localInWorktree: false });
  });

  test("no repository: the folder; a worktree git cannot name, or a folder that cannot be resolved, is unknown", async () => {
    const plain = fresh("plain");
    expect(await at(plain, false)).toEqual({ project: plain, local: plain, ownLocal: null, localInWorktree: false });
    expect(await at(plain, true)).toEqual({ project: plain, local: null, ownLocal: null, localInWorktree: false });
    const main = repo();
    expect(await at(main, false, { realpath: async () => null })).toEqual({ project: main, local: null, ownLocal: null, localInWorktree: false });
  });

  test("where git could not say, also the place of a folder that is no worktree is unknown: it may be a sub-folder or a worktree of its own", async () => {
    const main = repo();
    for (const worktree of [false, true]) {
      expect(await at(main, worktree, { resolveRepoRoots: async () => "unknown" })).toEqual({ project: main, local: null, ownLocal: null, localInWorktree: false });
    }
  });
});

describe.skipIf(WIN)("a folder whose .claude is where an account keeps its settings", () => {
  const home = process.env.HOME!;
  const fileIn = (folder: string) => ({ ...projectSettingsFile({ kind: "project", folder }), kind: "project" as const });
  const codeOf = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
      return "resolved";
    } catch (e) {
      return (e as { code?: string }).code ?? "thrown";
    }
  };

  test("the home folder and every Claude account's config folder are listed", async () => {
    const folders = await claudeAccountFolders();
    expect(folders).toContain(path.join(home, ".claude"));
    // The built-in account, whose config folder is the one this process hands Claude.
    expect(folders).toContain(process.env.CLAUDE_CONFIG_DIR!);
  });

  test("is told by real paths, with a .claude that is not there yet judged by where a write would make it", async () => {
    const accountHome = fresh("acct");
    const accounts = [path.join(home, ".claude"), path.join(accountHome, ".claude")];
    expect(await isAccountSettingsFolder(home, accounts)).toBe(true);
    const viaLink = path.join(fresh("link"), "home");
    symlinkSync(home, viaLink);
    expect(await isAccountSettingsFolder(viaLink, accounts)).toBe(true);
    mkdirSync(path.join(accountHome, ".claude"));
    expect(await isAccountSettingsFolder(`${accountHome}/./`, accounts)).toBe(true);
    // A repository's own .claude, and one whose folder is gone.
    const plain = repo();
    expect(await isAccountSettingsFolder(plain, accounts)).toBe(false);
    mkdirSync(path.join(plain, ".claude"));
    expect(await isAccountSettingsFolder(plain, accounts)).toBe(false);
    expect(await isAccountSettingsFolder(path.join(plain, "gone"), accounts)).toBeNull();
  });

  test("an edit, an undo's write and a removal of such a file are refused, and nothing is written; a project's own file still is", async () => {
    const own = fileIn(home);
    for (const step of [settingsFileIo.readForEdit(own), settingsFileIo.write(own, "{}\n"), settingsFileIo.remove(own)]) {
      expect(await codeOf(step)).toBe("invalid");
    }
    expect(existsSync(path.join(home, ".claude"))).toBe(false);
    const project = fileIn(repo());
    expect(await settingsFileIo.readForEdit(project)).toBeNull();
    await settingsFileIo.write(project, "{}\n");
    expect(readFileSync(project.path, "utf8")).toBe("{}\n");
    await settingsFileIo.remove(project);
    expect(existsSync(project.path)).toBe(false);
  });

  test("a write into a folder that is gone says so, and makes nothing", async () => {
    const gone = path.join(fresh("vanished"), "gone");
    const at = fileIn(gone);
    // The look first: an edit reads the file before it writes, and the folder goes away in between.
    mkdirSync(gone);
    expect(await settingsFileIo.readForEdit(at)).toBeNull();
    Bun.spawnSync(["/bin/rmdir", gone]);
    expect(await codeOf(settingsFileIo.write(at, "{}\n"))).toBe("not-found");
    expect(existsSync(gone)).toBe(false);
  });
});

describe.skipIf(WIN)("the originals of a removed account, by the folder a record names", () => {
  const inUse = () => process.env.CLAUDE_CONFIG_DIR!;
  const save = (harnessId: string, folder: string) =>
    saveBackup(DATA_DIR, { target: { kind: "user", harnessId }, path: path.join(folder, "settings.json"), before: "{}\n", wrote: textHash("{}") });
  const stays = (id: string): boolean => {
    try {
      return loadBackup(DATA_DIR, id).before === "{}\n";
    } catch {
      return false;
    }
  };

  test("a recorded folder's key comes from its text alone, and equals the key of any spelling of the folder it was recorded from", () => {
    const real = fresh("Real");
    const link = path.join(fresh("spelled"), "link");
    symlinkSync(real, link);
    expect(realFolderPath(link)).toBe(real);
    expect(recordedFolderKey(realFolderPath(link))).toBe(folderKeyOf(real));
    expect(recordedFolderKey(`${real}/./x/..`)).toBe(recordedFolderKey(real));
    // Not followed: the link's own spelling stays.
    expect(recordedFolderKey(link)).not.toBe(folderKeyOf(link));
    expect(recordedFolderKey("/A/b") === recordedFolderKey("/a/B")).toBe(process.platform === "darwin");
  });

  test("S8: a path in a planted record is not looked up in this process: one that only leads to an account's folder is nobody's", async () => {
    mkdirSync(inUse(), { recursive: true });
    const lead = path.join(fresh("planted"), "lead");
    symlinkSync(inUse(), lead);
    const id = await save("gone", lead);
    // As an agent could write it: with no real folder in it.
    const [hash, time] = id.split("-");
    const file = path.join(DATA_DIR, "claude-ext-backups", hash!, `${time}.json`);
    const { folder: _, ...planted } = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    await Bun.write(file, JSON.stringify(planted));
    await dropBackupsOfRemovedAccounts(DATA_DIR);
    expect(existsSync(file)).toBe(false);
  });

  test("the original of a removed account that reached its folder through a link stays while another account keeps its settings there", async () => {
    mkdirSync(inUse(), { recursive: true });
    const lead = path.join(fresh("removed"), "lead");
    symlinkSync(inUse(), lead);
    const shared = await save("gone", lead);
    const spelled = await save("gone-too", inUse());
    const alone = await save("gone", fresh("alone"));
    await dropBackupsOfRemovedAccounts(DATA_DIR);
    expect([stays(shared), stays(spelled), stays(alone)]).toEqual([true, true, false]);
    expect(readdirSync(path.join(DATA_DIR, "claude-ext-backups")).length).toBeGreaterThan(0);
  });
});
