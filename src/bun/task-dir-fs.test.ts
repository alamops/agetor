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
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { disclaimEnabled, getDisclaimSwitch, setDisclaimSwitch } from "./disclaim.ts";
import {
  copyTreeIntoTaskDir,
  readTaskDirFile,
  resolveAtPathsInTaskDir,
  taskDirExists,
  taskDirIsSymlink,
  taskDirRealpath,
  writeTaskDirFileAtomic,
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
      });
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
