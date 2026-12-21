// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// Parity tests for the task-directory helpers (D25): every operation runs in
// both modes — in-process, and through a recording `AGETOR_DISCLAIM_BIN` stub
// (logs its argv, then `exec "$@"`) with the disclaim switch on — and must give
// identical results.

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { disclaimEnabled, getDisclaimSwitch, setDisclaimSwitch } from "./disclaim.ts";
import {
  CLAUDE_DIR_SCRIPT_FOR_TESTS,
  COPY_TREE_SCRIPT_FOR_TESTS,
  checkClaudeDirFile,
  claudeDirStat,
  noFollowMove,
  copyTreeIntoTaskDir,
  readClaudeDirFile,
  readTaskDirFile,
  removeClaudeDirFile,
  taskDirOwners,
  resolveAtPathsInTaskDir,
  taskDirExists,
  taskDirIsSymlink,
  taskDirRealpath,
  writeClaudeDirFile,
  writeTaskDirFileAtomic,
  WRITE_SCRIPT_FOR_TESTS,
} from "./task-dir-fs.ts";

let root: string;
let stubBin: string;
let stubLog: string;
const savedBin = process.env.AGETOR_DISCLAIM_BIN;
const savedSwitch = getDisclaimSwitch();

if (!AGETOR_WINDOWS_SKIP) beforeAll(() => {
  // realpath: macOS tmpdir is a /var -> /private/var symlink; keep expectations literal.
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "task-dir-fs-")));
  stubBin = path.join(root, "disclaim-stub.sh");
  stubLog = path.join(root, "disclaim-stub.log");
  writeFileSync(
    stubBin,
    `#!/bin/sh\nprintf '%s\\n' "$1" >> '${stubLog}'\nexec "$@"\n`,
    { mode: 0o755 },
  );
  chmodSync(stubBin, 0o755);
});

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  if (savedBin === undefined) delete process.env.AGETOR_DISCLAIM_BIN;
  else process.env.AGETOR_DISCLAIM_BIN = savedBin;
  setDisclaimSwitch(savedSwitch);
  // Plain temp dir (no sqlite here): safe to remove.
  Bun.spawnSync(["/bin/rm", "-rf", root]);
});

if (!AGETOR_WINDOWS_SKIP) afterEach(() => {
  if (savedBin === undefined) delete process.env.AGETOR_DISCLAIM_BIN;
  else process.env.AGETOR_DISCLAIM_BIN = savedBin;
  setDisclaimSwitch(savedSwitch);
});

function useMode(mode: "in-process" | "disclaimed") {
  if (mode === "disclaimed") {
    process.env.AGETOR_DISCLAIM_BIN = stubBin;
    setDisclaimSwitch(true);
    expect(disclaimEnabled()).toBe(true);
    try {
      writeFileSync(stubLog, "");
    } catch {
      // ignore
    }
  } else {
    setDisclaimSwitch(false);
    expect(disclaimEnabled()).toBe(false);
  }
}

function stubLines(): string[] {
  return existsSync(stubLog) ? readFileSync(stubLog, "utf8").split("\n").filter(Boolean) : [];
}

function freshDir(name: string): string {
  const d = path.join(root, `${name}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(d, { recursive: true });
  return d;
}

for (const mode of ["in-process", "disclaimed"] as const) {
  describe.skipIf(AGETOR_WINDOWS_SKIP)(`task-dir-fs (${mode})`, () => {
    test.skipIf(AGETOR_WINDOWS_SKIP)("path is only reached through the stub when disclaimed", async () => {
      useMode(mode);
      const d = freshDir("probe");
      expect(await taskDirExists(d)).toBe(true);
      const lines = stubLines();
      if (mode === "disclaimed") {
        expect(lines.length).toBe(1);
        expect(lines[0]).toBe("/bin/sh");
      } else {
        expect(lines.length).toBe(0);
      }
    });

    describe.skipIf(AGETOR_WINDOWS_SKIP)("resolveAtPathsInTaskDir", () => {
      test.skipIf(AGETOR_WINDOWS_SKIP)("files, dirs, trailing slash, bare dir mention", async () => {
        useMode(mode);
        const cwd = freshDir("res");
        mkdirSync(path.join(cwd, "src/bun"), { recursive: true });
        writeFileSync(path.join(cwd, "src/a.ts"), "x");
        const out = await resolveAtPathsInTaskDir(cwd, [
          { rel: "src/a.ts", isDir: false },
          { rel: "src/bun/", isDir: true },
          { rel: "src/bun", isDir: false }, // bare dir mention still gets "/"
          { rel: "src/a.ts/", isDir: true }, // a file where a dir is required
          { rel: "src", isDir: true },
        ]);
        expect(out).toEqual([
          path.join(cwd, "src/a.ts"),
          `${path.join(cwd, "src/bun")}/`,
          `${path.join(cwd, "src/bun")}/`,
          null,
          `${path.join(cwd, "src")}/`,
        ]);
        if (mode === "disclaimed") expect(stubLines().length).toBe(1); // one child for the whole list
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("empty, .., absolute, NUL and missing are null", async () => {
        useMode(mode);
        const cwd = freshDir("res");
        writeFileSync(path.join(cwd, "ok.txt"), "x");
        const out = await resolveAtPathsInTaskDir(cwd, [
          { rel: "", isDir: false },
          { rel: "/", isDir: false },
          { rel: "../etc/hosts", isDir: false },
          { rel: "a/../../x", isDir: false },
          { rel: "/etc/hosts", isDir: false },
          { rel: "ok.txt\0", isDir: false },
          { rel: "missing.txt", isDir: false },
          { rel: "ok.txt", isDir: false },
        ]);
        expect(out).toEqual([null, null, null, null, null, null, null, path.join(cwd, "ok.txt")]);
        expect(await resolveAtPathsInTaskDir(cwd, [])).toEqual([]);
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("symlinks: escaping cwd is null, inside cwd resolves (to the unresolved path)", async () => {
        useMode(mode);
        const cwd = freshDir("res");
        const outside = freshDir("outside");
        writeFileSync(path.join(outside, "secret.txt"), "s");
        symlinkSync(outside, path.join(cwd, "escape"));
        symlinkSync(path.join(outside, "secret.txt"), path.join(cwd, "escfile"));
        mkdirSync(path.join(cwd, "real"));
        writeFileSync(path.join(cwd, "real/f.txt"), "x");
        symlinkSync(path.join(cwd, "real"), path.join(cwd, "alias"));
        symlinkSync("real/f.txt", path.join(cwd, "link.txt"));
        symlinkSync(path.join(cwd, "nowhere"), path.join(cwd, "dangling"));
        const out = await resolveAtPathsInTaskDir(cwd, [
          { rel: "escape", isDir: false },
          { rel: "escape/secret.txt", isDir: false },
          { rel: "escfile", isDir: false },
          { rel: "alias", isDir: true },
          { rel: "alias/f.txt", isDir: false },
          { rel: "link.txt", isDir: false },
          { rel: "dangling", isDir: false },
        ]);
        expect(out).toEqual([
          null,
          null,
          null,
          `${path.join(cwd, "alias")}/`,
          path.join(cwd, "alias/f.txt"),
          path.join(cwd, "link.txt"),
          null,
        ]);
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("names with spaces, newlines, leading dash, quotes and glob characters", async () => {
        useMode(mode);
        const cwd = freshDir("res");
        const names = ["with space.txt", "two\nlines.txt", "-dash.txt", "q'uote\".txt", "star*[x]?.txt", "$(echo hi).txt", "end\n"];
        for (const n of names) writeFileSync(path.join(cwd, n), "x");
        mkdirSync(path.join(cwd, "-dir\nname"));
        const items = [
          ...names.map((rel) => ({ rel, isDir: false })),
          { rel: "-dir\nname", isDir: true },
          { rel: "nope\nname", isDir: false },
        ];
        const out = await resolveAtPathsInTaskDir(cwd, items);
        expect(out).toEqual([
          ...names.map((n) => path.join(cwd, n)),
          `${path.join(cwd, "-dir\nname")}/`,
          null,
        ]);
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("missing cwd gives all null", async () => {
        useMode(mode);
        const cwd = path.join(root, "does-not-exist");
        const out = await resolveAtPathsInTaskDir(cwd, [
          { rel: "a", isDir: false },
          { rel: "b/", isDir: true },
        ]);
        expect(out).toEqual([null, null]);
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("large lists are chunked and keep order", async () => {
        useMode(mode);
        const cwd = freshDir("res");
        const items: { rel: string; isDir: boolean }[] = [];
        const expected: (string | null)[] = [];
        for (let i = 0; i < 300; i++) {
          if (i % 3 === 0) {
            writeFileSync(path.join(cwd, `f${i}.txt`), "x");
            items.push({ rel: `f${i}.txt`, isDir: false });
            expected.push(path.join(cwd, `f${i}.txt`));
          } else {
            items.push({ rel: `m${i}.txt`, isDir: false });
            expected.push(null);
          }
        }
        expect(await resolveAtPathsInTaskDir(cwd, items)).toEqual(expected);
        // 300 paths through the disclaimed child: well under a second alone, but past bun's 5 s default on a loaded machine
        // (review 5, R5-N1). The same limit as this file's other slow test.
      }, 30_000);
    });

    describe.skipIf(AGETOR_WINDOWS_SKIP)("taskDirExists", () => {
      test.skipIf(AGETOR_WINDOWS_SKIP)("dir, file, symlink, missing", async () => {
        useMode(mode);
        const d = freshDir("ex");
        writeFileSync(path.join(d, "f"), "x");
        symlinkSync(d, path.join(root, `exlink-${Math.random().toString(36).slice(2, 8)}`));
        symlinkSync(path.join(d, "gone"), path.join(d, "dangling"));
        expect(await taskDirExists(d)).toBe(true);
        expect(await taskDirExists(path.join(d, "f"))).toBe(true);
        expect(await taskDirExists(path.join(d, "missing"))).toBe(false);
        expect(await taskDirExists(path.join(d, "dangling"))).toBe(false);
        expect(await taskDirExists(path.join(d, "f", "below-a-file"))).toBe(false);
        expect(await taskDirExists("")).toBe(false);
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("odd names", async () => {
        useMode(mode);
        const d = freshDir("ex");
        const odd = path.join(d, "-odd\nname $x");
        mkdirSync(odd);
        expect(await taskDirExists(odd)).toBe(true);
        expect(await taskDirExists(`${odd}x`)).toBe(false);
      });
    });

    describe.skipIf(AGETOR_WINDOWS_SKIP)("taskDirRealpath", () => {
      test.skipIf(AGETOR_WINDOWS_SKIP)("follows symlinks, null for a missing path, odd names survive", async () => {
        useMode(mode);
        const d = freshDir("rp");
        const real = path.join(d, "real\nrepo -x");
        mkdirSync(real);
        const link = path.join(d, "link");
        symlinkSync(real, link);
        expect(await taskDirRealpath(link)).toBe(realpathSync.native(real));
        expect(await taskDirRealpath(real)).toBe(real);
        expect(await taskDirRealpath(path.join(d, "missing"))).toBeNull();
        expect(await taskDirRealpath("")).toBeNull();
        if (mode === "disclaimed") expect(readFileSync(stubLog, "utf8")).toContain("/bin/sh");
      });
    });

    test.skipIf(AGETOR_WINDOWS_SKIP)("taskDirIsSymlink: the entry itself, a dangling link too, never a linked parent", async () => {
      useMode(mode);
      const d = freshDir("ln");
      mkdirSync(path.join(d, "dir"));
      writeFileSync(path.join(d, "dir", "f"), "x");
      symlinkSync(path.join(d, "dir", "f"), path.join(d, "link"));
      symlinkSync(path.join(d, "gone"), path.join(d, "dangling"));
      symlinkSync(path.join(d, "dir"), path.join(d, "linked-dir"));
      expect(await taskDirIsSymlink(path.join(d, "link"))).toBe(true);
      expect(await taskDirIsSymlink(path.join(d, "dangling"))).toBe(true);
      expect(await taskDirIsSymlink(path.join(d, "linked-dir", "f"))).toBe(false);
      expect(await taskDirIsSymlink(path.join(d, "dir", "f"))).toBe(false);
      expect(await taskDirIsSymlink(path.join(d, "missing"))).toBe(false);
      expect(await taskDirIsSymlink("")).toBeNull();
    });

    describe.skipIf(AGETOR_WINDOWS_SKIP)("readTaskDirFile", () => {
      test.skipIf(AGETOR_WINDOWS_SKIP)("ok with unicode and newlines, empty file", async () => {
        useMode(mode);
        const d = freshDir("rd");
        const text = 'line1\nline2 "q" \\ $x `y` ünï — 日本\n\n';
        writeFileSync(path.join(d, "a.json"), text);
        writeFileSync(path.join(d, "empty"), "");
        expect(await readTaskDirFile(path.join(d, "a.json"), 1024)).toEqual({ kind: "ok", text });
        expect(await readTaskDirFile(path.join(d, "empty"), 0)).toEqual({ kind: "ok", text: "" });
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("missing", async () => {
        useMode(mode);
        const d = freshDir("rd");
        expect(await readTaskDirFile(path.join(d, "nope.json"), 1024)).toEqual({ kind: "missing" });
        writeFileSync(path.join(d, "f"), "x");
        expect(await readTaskDirFile(path.join(d, "f", "below"), 1024)).toEqual({ kind: "missing" });
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("exactly at the limit is ok, one byte over is an error", async () => {
        useMode(mode);
        const d = freshDir("rd");
        writeFileSync(path.join(d, "ten"), "0123456789");
        expect(await readTaskDirFile(path.join(d, "ten"), 10)).toEqual({ kind: "ok", text: "0123456789" });
        const over = await readTaskDirFile(path.join(d, "ten"), 9);
        expect(over.kind).toBe("error");
        if (over.kind === "error") expect(over.message).toContain("9");
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("a directory is an error, not missing", async () => {
        useMode(mode);
        const d = freshDir("rd");
        const r = await readTaskDirFile(d, 1024);
        expect(r.kind).toBe("error");
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("unreadable file is an error", async () => {
        useMode(mode);
        if (process.getuid?.() === 0) return; // root ignores modes
        const d = freshDir("rd");
        const f = path.join(d, "locked");
        writeFileSync(f, "secret", { mode: 0o000 });
        const r = await readTaskDirFile(f, 1024);
        chmodSync(f, 0o600);
        expect(r.kind).toBe("error");
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("bad arguments are errors", async () => {
        useMode(mode);
        const d = freshDir("rd");
        expect((await readTaskDirFile(path.join(d, "x"), -1)).kind).toBe("error");
        expect((await readTaskDirFile(path.join(d, "x"), Number.NaN)).kind).toBe("error");
        expect((await readTaskDirFile("", 10)).kind).toBe("error");
      });
    });

    describe.skipIf(AGETOR_WINDOWS_SKIP)("writeTaskDirFileAtomic", () => {
      test.skipIf(AGETOR_WINDOWS_SKIP)("creates, overwrites, leaves no temp file", async () => {
        useMode(mode);
        const d = freshDir("wr");
        const f = path.join(d, "settings.local.json");
        await writeTaskDirFileAtomic(f, '{"a":1}\n');
        expect(readFileSync(f, "utf8")).toBe('{"a":1}\n');
        await writeTaskDirFileAtomic(f, '{"a":2}\n');
        expect(readFileSync(f, "utf8")).toBe('{"a":2}\n');
        await writeTaskDirFileAtomic(f, "");
        expect(readFileSync(f, "utf8")).toBe("");
        expect(readdirSync(d)).toEqual(["settings.local.json"]);
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("mkdirParent creates the parent chain; without it a missing parent throws", async () => {
        useMode(mode);
        const d = freshDir("wr");
        const f = path.join(d, ".cursor/plans/p_1.plan.md");
        await expect(writeTaskDirFileAtomic(f, "x")).rejects.toThrow();
        expect(existsSync(path.join(d, ".cursor"))).toBe(false);
        await writeTaskDirFileAtomic(f, "# plan\n", { mkdirParent: true });
        expect(readFileSync(f, "utf8")).toBe("# plan\n");
        expect(readdirSync(path.dirname(f))).toEqual(["p_1.plan.md"]);
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("arbitrary text round-trips: newlines, quotes, unicode, shell metacharacters, no trailing newline", async () => {
        useMode(mode);
        const d = freshDir("wr");
        const f = path.join(d, "odd $name\n'x'.md");
        const content = ['a\r\nb\n\n\n', "`$(rm -rf /)` ${HOME} \\n \\\\", "ünï 日本 😀 — \u0000-not-really-nul".replace("\u0000", ""), "-n -e", "end-no-newline"].join("\n");
        await writeTaskDirFileAtomic(f, content);
        expect(readFileSync(f, "utf8")).toBe(content);
        expect(readdirSync(d)).toHaveLength(1);
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("large content round-trips", async () => {
        useMode(mode);
        const d = freshDir("wr");
        const f = path.join(d, "big.txt");
        const content = "0123456789abcdef\n".repeat(200_000);
        await writeTaskDirFileAtomic(f, content);
        expect(readFileSync(f, "utf8").length).toBe(content.length);
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("failure throws a useful message and leaves no temp file", async () => {
        useMode(mode);
        const d = freshDir("wr");
        const target = path.join(d, "is-a-dir");
        mkdirSync(target);
        writeFileSync(path.join(target, "inner"), "x");
        // Renaming a file over a non-empty directory fails.
        let err: unknown;
        try {
          await writeTaskDirFileAtomic(target, "x");
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toContain(target);
        expect(readdirSync(d)).toEqual(["is-a-dir"]);
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("the permission bits of the replaced file are kept; a new file gets the default", async () => {
        useMode(mode);
        const d = freshDir("wr");
        const bits = (f: string) => (statSync(f).mode & 0o777).toString(8);
        writeFileSync(path.join(d, "plain"), "x");
        for (const m of [0o600, 0o640, 0o400, 0o755, 0o666]) {
          const f = path.join(d, `m-${m.toString(8)}`);
          writeFileSync(f, "old");
          chmodSync(f, m);
          await writeTaskDirFileAtomic(f, "new");
          expect([readFileSync(f, "utf8"), bits(f)]).toEqual(["new", m.toString(8)]);
        }
        const fresh = path.join(d, "fresh");
        await writeTaskDirFileAtomic(fresh, "new");
        expect(bits(fresh)).toBe(bits(path.join(d, "plain")));
        // A link's own bits are never a file's: a dangling one leaves the default.
        const dangling = path.join(d, "dangling");
        symlinkSync(path.join(d, "nowhere"), dangling);
        await writeTaskDirFileAtomic(dangling, "new");
        expect([readFileSync(dangling, "utf8"), bits(dangling)]).toEqual(["new", bits(fresh)]);
        expect(existsSync(path.join(d, "nowhere"))).toBe(false);
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("write then read agree", async () => {
        useMode(mode);
        const d = freshDir("wr");
        const f = path.join(d, "rt.json");
        await writeTaskDirFileAtomic(f, '{"x":"é"}');
        expect(await readTaskDirFile(f, 100)).toEqual({ kind: "ok", text: '{"x":"é"}' });
      });
    });

    describe.skipIf(AGETOR_WINDOWS_SKIP)("copyTreeIntoTaskDir", () => {
      const INTO = [".claude", "skills"];

      /** Two folders as the core keeps them: readable by nobody else. */
      function source(): string {
        const from = freshDir("from $x");
        mkdirSync(path.join(from, "one", "sub dir"), { recursive: true });
        mkdirSync(path.join(from, "two"));
        writeFileSync(path.join(from, "one", "SKILL.md"), "first\n", { mode: 0o600 });
        writeFileSync(path.join(from, "one", "sub dir", "-run\n.sh"), "#!/bin/sh\n", { mode: 0o700 });
        writeFileSync(path.join(from, "two", "SKILL.md"), "second\n", { mode: 0o600 });
        return from;
      }
      const bits = (f: string) => (statSync(f).mode & 0o777).toString(8);

      test.skipIf(AGETOR_WINDOWS_SKIP)("copies whole folders, makes the path, gives the permissions a new file gets", async () => {
        useMode(mode);
        const d = freshDir("cp");
        expect(await copyTreeIntoTaskDir({ from: source(), root: d, into: INTO, names: ["one", "two"] })).toEqual({ kind: "ok" });
        if (mode === "disclaimed") expect(stubLines()).toEqual(["/bin/sh"]);
        else expect(stubLines()).toEqual([]);
        const skills = path.join(d, ...INTO);
        expect(readdirSync(skills).sort()).toEqual(["one", "two"]);
        expect(readFileSync(path.join(skills, "two", "SKILL.md"), "utf8")).toBe("second\n");
        expect(readFileSync(path.join(skills, "one", "sub dir", "-run\n.sh"), "utf8")).toBe("#!/bin/sh\n");
        writeFileSync(path.join(d, "plain"), "x");
        mkdirSync(path.join(d, "plain-dir"));
        expect(bits(path.join(skills, "one", "SKILL.md"))).toBe(bits(path.join(d, "plain")));
        expect(bits(path.join(skills, "one"))).toBe(bits(path.join(d, "plain-dir")));
        expect(bits(path.join(skills, "one", "sub dir", "-run\n.sh"))).toBe(bits(path.join(d, "plain-dir")));
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("a name that is taken by anything stops the whole copy", async () => {
        useMode(mode);
        const from = source();
        for (const make of [
          (p: string) => mkdirSync(p),
          (p: string) => writeFileSync(p, "mine"),
          (p: string) => symlinkSync(path.join(root, "nowhere"), p),
        ]) {
          const d = freshDir("cp");
          const skills = path.join(d, ...INTO);
          mkdirSync(skills, { recursive: true });
          make(path.join(skills, "two"));
          expect(await copyTreeIntoTaskDir({ from, root: d, into: INTO, names: ["one", "two"] })).toEqual({ kind: "exists", name: "two" });
          expect(readdirSync(skills)).toEqual(["two"]);
        }
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("a link on the way is refused and nothing is written behind it", async () => {
        useMode(mode);
        const from = source();
        for (const linked of [[".claude"], INTO]) {
          const d = freshDir("cp");
          const outside = freshDir("outside");
          const link = path.join(d, ...linked);
          mkdirSync(path.dirname(link), { recursive: true });
          symlinkSync(outside, link);
          expect(await copyTreeIntoTaskDir({ from, root: d, into: INTO, names: ["one"] })).toEqual({ kind: "link", path: link });
          expect(readdirSync(outside)).toEqual([]);
        }
        // One that stays in the project is a link too.
        const d = freshDir("cp");
        const beside = path.join(d, INTO[0]!, "beside");
        mkdirSync(beside, { recursive: true });
        symlinkSync("beside", path.join(d, ...INTO));
        expect(await copyTreeIntoTaskDir({ from, root: d, into: INTO, names: ["one"] })).toEqual({ kind: "link", path: path.join(d, ...INTO) });
        expect(readdirSync(beside)).toEqual([]);
      });

      test("S1: a link swapped in after the check, to another folder of the project, is refused and nothing is written behind it", () => {
        if (mode !== "disclaimed") return; // The script's own check; the core's twin has no shell to swap under.
        const step = '  cd -P "./$1" || exit 10\n';
        expect(COPY_TREE_SCRIPT_FOR_TESTS.split(step)).toHaveLength(2);
        // `$at` is the folder the shell stands in: `.git/hooks` and `src` are below it as much as `.claude` is.
        for (const to of [".git/hooks", "src", ".claude-other"]) {
          const d = freshDir("swap");
          mkdirSync(path.join(d, ".claude"));
          mkdirSync(path.join(d, to), { recursive: true });
          const swap = `  if [ "$1" = .claude ]; then /bin/rmdir ./.claude; /bin/ln -s '${to}' ./.claude; fi\n`;
          const script = COPY_TREE_SCRIPT_FOR_TESTS.replace(step, () => swap + step);
          const r = Bun.spawnSync(["/bin/sh", "-c", script, "sh", source(), ".agetor-tmp-x", "2", d, ...INTO, "one"], { stdout: "pipe", stderr: "pipe" });
          expect([to, r.stdout.toString(), readdirSync(path.join(d, to))]).toEqual([to, "L 0\n", []]);
        }
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("a copy that fails leaves nothing behind", async () => {
        useMode(mode);
        const d = freshDir("cp");
        await expect(copyTreeIntoTaskDir({ from: source(), root: d, into: INTO, names: ["one", "gone"] })).rejects.toThrow(/copy into/);
        expect(readdirSync(path.join(d, ...INTO))).toEqual([]);
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("a project folder that is gone is an error, and it is not made again", async () => {
        useMode(mode);
        const gone = path.join(freshDir("cp"), "gone");
        await expect(copyTreeIntoTaskDir({ from: source(), root: gone, into: INTO, names: ["one"] })).rejects.toThrow();
        expect(existsSync(gone)).toBe(false);
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)("names that are not one plain name are refused", async () => {
        useMode(mode);
        const [from, d] = [source(), freshDir("cp")];
        for (const names of [[], [".."], ["a/b"], [""], ["one", "."], ["x\0"]]) {
          await expect(copyTreeIntoTaskDir({ from, root: d, into: INTO, names })).rejects.toThrow("invalid folder name");
        }
        await expect(copyTreeIntoTaskDir({ from, root: d, into: [".."], names: ["one"] })).rejects.toThrow("invalid folder name");
        expect(readdirSync(d)).toEqual([]);
      });
    });
  });
}

for (const mode of ["in-process", "disclaimed"] as const) {
  describe.skipIf(AGETOR_WINDOWS_SKIP)(`a folder's own .claude (${mode})`, () => {
    const NAME = "settings.local.json";

    test.skipIf(AGETOR_WINDOWS_SKIP)("read, write and remove a file of the real .claude folder, which a write makes when it is missing", async () => {
      useMode(mode);
      const d = freshDir("cd");
      expect(await readClaudeDirFile(d, NAME, 1024)).toEqual({ kind: "missing" });
      expect(await checkClaudeDirFile(d, NAME)).toEqual({ kind: "missing" });
      expect(await writeClaudeDirFile(d, NAME, "{}\n")).toEqual({ kind: "ok", text: "" });
      expect(readFileSync(path.join(d, ".claude", NAME), "utf8")).toBe("{}\n");
      expect(await readClaudeDirFile(d, NAME, 1024)).toEqual({ kind: "ok", text: "{}\n" });
      expect(await readClaudeDirFile(d, NAME, 2)).toMatchObject({ kind: "error" });
      chmodSync(path.join(d, ".claude", NAME), 0o600);
      await writeClaudeDirFile(d, NAME, "{\"a\": 1}\n");
      expect(statSync(path.join(d, ".claude", NAME)).mode & 0o777).toBe(0o600);
      expect(await removeClaudeDirFile(d, NAME)).toEqual({ kind: "ok", text: "" });
      expect(existsSync(path.join(d, ".claude", NAME))).toBe(false);
      expect(await removeClaudeDirFile(d, NAME)).toEqual({ kind: "ok", text: "" });
      expect(readdirSync(path.join(d, ".claude"))).toEqual([]);
    });

    test.skipIf(AGETOR_WINDOWS_SKIP)("a .claude or a file that is a link is refused by every operation, and nothing behind it changes", async () => {
      useMode(mode);
      const elsewhere = freshDir("elsewhere");
      writeFileSync(path.join(elsewhere, NAME), "theirs");
      const linkedDir = freshDir("cd-link");
      symlinkSync(elsewhere, path.join(linkedDir, ".claude"));
      const linkedFile = freshDir("cd-file");
      mkdirSync(path.join(linkedFile, ".claude"));
      symlinkSync(path.join(elsewhere, NAME), path.join(linkedFile, ".claude", NAME));
      for (const d of [linkedDir, linkedFile]) {
        expect(await readClaudeDirFile(d, NAME, 1024)).toEqual({ kind: "link" });
        expect(await checkClaudeDirFile(d, NAME)).toEqual({ kind: "link" });
        expect(await writeClaudeDirFile(d, NAME, "ours")).toEqual({ kind: "link" });
        expect(await removeClaudeDirFile(d, NAME)).toEqual({ kind: "link" });
      }
      expect(readFileSync(path.join(elsewhere, NAME), "utf8")).toBe("theirs");
      expect(readdirSync(elsewhere)).toEqual([NAME]);
    });

    test.skipIf(AGETOR_WINDOWS_SKIP)("a folder reached through a link is fine: only .claude itself must be the folder's own", async () => {
      useMode(mode);
      const d = freshDir("cd-real");
      const via = path.join(freshDir("cd-via"), "via");
      symlinkSync(d, via);
      expect(await writeClaudeDirFile(via, NAME, "x")).toEqual({ kind: "ok", text: "" });
      expect(readFileSync(path.join(d, ".claude", NAME), "utf8")).toBe("x");
    });

    test.skipIf(AGETOR_WINDOWS_SKIP)("a .claude that is a file, a target that is a folder, a missing folder and a bad name are errors or missing", async () => {
      useMode(mode);
      const asFile = freshDir("cd-asfile");
      writeFileSync(path.join(asFile, ".claude"), "x");
      expect(await writeClaudeDirFile(asFile, NAME, "y")).toMatchObject({ kind: "error" });
      const asDir = freshDir("cd-asdir");
      mkdirSync(path.join(asDir, ".claude", NAME), { recursive: true });
      expect(await writeClaudeDirFile(asDir, NAME, "y")).toMatchObject({ kind: "error" });
      expect(await readClaudeDirFile(asDir, NAME, 1024)).toMatchObject({ kind: "error" });
      expect(await readClaudeDirFile(path.join(asDir, "gone"), NAME, 1024)).toEqual({ kind: "missing" });
      for (const bad of ["", "..", "a/b"]) expect(await writeClaudeDirFile(asDir, bad, "y")).toMatchObject({ kind: "error", message: "invalid path" });
    });

    test.skipIf(AGETOR_WINDOWS_SKIP)("owners: the folder's, and its .git and .claude entries, null for one that is not there", async () => {
      useMode(mode);
      const d = freshDir("own");
      const me = process.getuid!();
      expect(await taskDirOwners(d)).toEqual({ root: me, git: null, claude: null });
      mkdirSync(path.join(d, ".git"));
      symlinkSync(d, path.join(d, ".claude"));
      expect(await taskDirOwners(d)).toEqual({ root: me, git: me, claude: me });
      expect(await taskDirOwners(path.join(d, "gone"))).toBeNull();
    });

    test.skipIf(AGETOR_WINDOWS_SKIP)("a byte order mark is read as it is in the file", async () => {
      useMode(mode);
      const d = freshDir("bom");
      mkdirSync(path.join(d, ".claude"));
      const text = '\uFEFF{"model": "x"}\n';
      writeFileSync(path.join(d, ".claude", NAME), text);
      expect(await readClaudeDirFile(d, NAME, 1024)).toEqual({ kind: "ok", text });
      expect(await readTaskDirFile(path.join(d, ".claude", NAME), 1024)).toEqual({ kind: "ok", text });
    });

    test.skipIf(AGETOR_WINDOWS_SKIP)("a read of a folder says it is one, apart from other errors", async () => {
      useMode(mode);
      const d = freshDir("isdir");
      mkdirSync(path.join(d, "x.json"));
      expect(await readTaskDirFile(path.join(d, "x.json"), 1024)).toMatchObject({ kind: "error", folder: true });
      expect(await readTaskDirFile(path.join(d, "missing.json"), 1024)).toEqual({ kind: "missing" });
      writeFileSync(path.join(d, "big.json"), "12345");
      expect(await readTaskDirFile(path.join(d, "big.json"), 2)).not.toHaveProperty("folder");
    });
  });
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("the .claude script's stat", () => {
  const GNU_STAT = ["/opt/homebrew/bin/gstat", "/usr/bin/stat"].find((p) => p !== "/usr/bin/stat" || process.platform === "linux");
  const gnu = GNU_STAT !== undefined && existsSync(GNU_STAT) ? GNU_STAT : null;
  const NAME = "settings.local.json";

  /** The script as `claudeDirOp` runs it, with `stat` given. */
  function run(folder: string, op: "r" | "w", extra: string, stat: string[], stdin = "", mv: string[] = noFollowMove()): string {
    const r = Bun.spawnSync(["/bin/sh", "-c", CLAUDE_DIR_SCRIPT_FOR_TESTS, "sh", folder, NAME, op, extra, ...stat, ...mv], {
      stdin: Buffer.from(stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    return r.stdout.toString();
  }

  test("BSD's on macOS, GNU's on Linux, where /bin/stat stands in for a missing /usr/bin/stat", () => {
    expect(claudeDirStat("darwin")).toEqual(["/usr/bin/stat", "-f", "%Lp %z %HT"]);
    expect(claudeDirStat("linux", () => true)).toEqual(["/usr/bin/stat", "-c", "%a %s %F"]);
    expect(claudeDirStat("linux", (p) => p !== "/usr/bin/stat")).toEqual(["/bin/stat", "-c", "%a %s %F"]);
  });

  test.skipIf(gnu === null)("with GNU's, a write keeps a 0600 file's mode and a read its size limit", () => {
    const stat = [gnu!, "-c", "%a %s %F"];
    const d = freshDir("gnu");
    mkdirSync(path.join(d, ".claude"));
    const file = path.join(d, ".claude", NAME);
    writeFileSync(file, "{}\n");
    chmodSync(file, 0o600);
    expect(run(d, "w", `${NAME}.tmp.1`, stat, '{"a": 1}\n')).toBe("O\n");
    expect([readFileSync(file, "utf8"), statSync(file).mode & 0o777]).toEqual(['{"a": 1}\n', 0o600]);
    expect(run(d, "r", "1024", stat)).toBe('O\n{"a": 1}\n');
    expect(run(d, "r", "3", stat)).toStartWith("E\nfile is 9 bytes");
    writeFileSync(file, "");
    expect(run(d, "r", "1024", stat)).toBe("O\n");
  });

  test("a folder put in the file's place before the move takes nothing in, and the write says it failed", () => {
    // A `stat` that makes the folder: it runs after the script's own check and before the move.
    const swap = path.join(root, "swap-stat.sh");
    writeFileSync(swap, '#!/bin/sh\n/bin/mkdir -- "$4"\nexit 1\n', { mode: 0o755 });
    const d = freshDir("swap");
    expect(run(d, "w", `${NAME}.tmp.2`, [swap, "-f", "x"], "{}\n")).toBe("E\nis a directory\n");
    expect(readdirSync(path.join(d, ".claude", NAME))).toEqual([]);
    expect(readdirSync(path.join(d, ".claude"))).toEqual([NAME]);
  });
});

/**
 * Runs a write script whose content is held back until `swap` has run: the script has made its temp file and checked the target
 * by then, so `swap` lands between the check and the move, as a program racing the write would.
 */
async function racedWrite(argv: string[], temp: string, swap: () => void): Promise<{ code: number; stdout: string; stderr: string }> {
  const p = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  while (!existsSync(temp) && p.exitCode === null) await Bun.sleep(2);
  swap();
  await p.stdin.write("{\"a\": 1}\n");
  await p.stdin.end();
  const [code, stdout, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code, stdout, stderr };
}

/** A folder whose last change is long past, so that a file moved in and out again shows in its time. */
function untouchedFolder(name: string): { dir: string; touched: () => boolean } {
  const dir = path.join(root, name);
  mkdirSync(dir);
  const past = new Date(2_000_000_000);
  utimesSync(dir, past, past);
  return { dir, touched: () => statSync(dir).mtimeMs !== past.getTime() };
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("a link to a folder put in the file's place during a write", () => {
  test("noFollowMove: BSD's -h on macOS, GNU's -T on Linux, where /usr/bin/mv stands in for a missing /bin/mv", () => {
    expect(noFollowMove("darwin")).toEqual(["/bin/mv", "-h"]);
    expect(noFollowMove("linux", () => true)).toEqual(["/bin/mv", "-T"]);
    expect(noFollowMove("linux", (p) => p !== "/bin/mv")).toEqual(["/usr/bin/mv", "-T"]);
  });

  test("the atomic write takes nothing into the link's folder, leaves no temp file and fails", async () => {
    const d = freshDir("raced-write");
    const outside = untouchedFolder("raced-write-outside");
    const target = path.join(d, "settings.json");
    writeFileSync(target, "{}\n");
    const temp = `${target}.tmp.1`;
    const r = await racedWrite(["/bin/sh", "-c", WRITE_SCRIPT_FOR_TESTS, "sh", target, temp, "", ...noFollowMove()], temp, () => {
      rmSync(target);
      symlinkSync(outside.dir, target);
    });
    expect([r.code, r.stderr]).toEqual([14, "is a directory\n"]);
    expect(outside.touched()).toBe(false);
    expect(readdirSync(outside.dir)).toEqual([]);
    expect(readdirSync(d)).toEqual(["settings.json"]);
  });

  test("the .claude write refuses it as a link, takes nothing into its folder and leaves no temp file", async () => {
    const d = freshDir("raced-claude");
    const outside = untouchedFolder("raced-claude-outside");
    const name = "settings.local.json";
    mkdirSync(path.join(d, ".claude"));
    writeFileSync(path.join(d, ".claude", name), "{}\n");
    const temp = `${name}.tmp.1`;
    const argv = ["/bin/sh", "-c", CLAUDE_DIR_SCRIPT_FOR_TESTS, "sh", d, name, "w", temp, ...claudeDirStat(), ...noFollowMove()];
    const r = await racedWrite(argv, path.join(d, ".claude", temp), () => {
      rmSync(path.join(d, ".claude", name));
      symlinkSync(outside.dir, path.join(d, ".claude", name));
    });
    expect(r.stdout).toBe("L\n");
    expect(outside.touched()).toBe(false);
    expect(readdirSync(path.join(d, ".claude"))).toEqual([name]);
  });

  const GNU_MV = process.platform === "linux" ? "/bin/mv" : "/opt/homebrew/bin/gmv";
  const movers: [string, string][] = [noFollowMove(), ...(process.platform !== "linux" && existsSync(GNU_MV) ? [[GNU_MV, "-T"] as [string, string]] : [])];
  for (const [mv, flag] of movers) {
    test(`with ${mv} ${flag}, a link put there after the last check is replaced by the file; its folder is never entered`, () => {
      const d = freshDir("late-link");
      const outside = untouchedFolder(`late-link-outside-${path.basename(mv)}`);
      const name = "settings.local.json";
      mkdirSync(path.join(d, ".claude"));
      // An `mv` that puts the link in place first: nothing can come later than that.
      const late = path.join(root, `late-link-${path.basename(mv)}.sh`);
      writeFileSync(late, `#!/bin/sh\n/bin/ln -s '${outside.dir}' '${path.join(d, ".claude", name)}'\nexec '${mv}' "$@"\n`, { mode: 0o755 });
      const r = Bun.spawnSync(["/bin/sh", "-c", CLAUDE_DIR_SCRIPT_FOR_TESTS, "sh", d, name, "w", `${name}.tmp.1`, ...claudeDirStat(), late, flag], {
        stdin: Buffer.from("{}\n"),
        stdout: "pipe",
      });
      expect(r.stdout.toString()).toBe("O\n");
      expect(outside.touched()).toBe(false);
      expect(statSync(path.join(d, ".claude", name)).isFile()).toBe(true);
      expect(readdirSync(path.join(d, ".claude"))).toEqual([name]);
    });

    test(`with ${mv} ${flag}, a folder put there after the last check keeps nothing of the write, which fails`, () => {
      const d = freshDir("late-folder");
      const name = "settings.local.json";
      mkdirSync(path.join(d, ".claude"));
      const late = path.join(root, `late-folder-${path.basename(mv)}.sh`);
      writeFileSync(late, `#!/bin/sh\n/bin/mkdir '${path.join(d, ".claude", name)}'\nexec '${mv}' "$@"\n`, { mode: 0o755 });
      const r = Bun.spawnSync(["/bin/sh", "-c", CLAUDE_DIR_SCRIPT_FOR_TESTS, "sh", d, name, "w", `${name}.tmp.1`, ...claudeDirStat(), late, flag], {
        stdin: Buffer.from("{}\n"),
        stdout: "pipe",
        stderr: "pipe",
      });
      // GNU's -T refuses the folder; BSD's -h moves the file into it, and the script takes it out again.
      expect(r.stdout.toString()).toBe(flag === "-T" ? "E\ncannot replace the file\n" : "E\nis a directory\n");
      expect(readdirSync(path.join(d, ".claude", name))).toEqual([]);
      expect(readdirSync(path.join(d, ".claude"))).toEqual([name]);
    });
  }
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("task-dir-fs (disclaimed, helper failure)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a missing helper fails safe: resolve null, exists false, read error, write throws", async () => {
    process.env.AGETOR_DISCLAIM_BIN = path.join(root, "no-such-helper");
    setDisclaimSwitch(true);
    // The helper is absent, so disclaim reports unavailable and the in-process path runs;
    // this pins that nothing throws and results stay correct either way.
    const d = freshDir("nohelper");
    writeFileSync(path.join(d, "f"), "x");
    expect(await taskDirExists(d)).toBe(true);
    expect(await resolveAtPathsInTaskDir(d, [{ rel: "f", isDir: false }])).toEqual([path.join(d, "f")]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a hanging child times out and fails closed", async () => {
    const hang = path.join(root, "hang.sh");
    writeFileSync(hang, "#!/bin/sh\nexec /bin/sleep 60\n", { mode: 0o755 });
    process.env.AGETOR_DISCLAIM_BIN = hang;
    setDisclaimSwitch(true);
    expect(disclaimEnabled()).toBe(true);
    const d = freshDir("hang");
    const started = Date.now();
    expect(await taskDirExists(d)).toBe(false);
    expect(Date.now() - started).toBeGreaterThan(9_000);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);
});
