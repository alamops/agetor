// The settings editor (docs/plans/claude-mcp-plugins-parity.md §3.10, T6). Every path of a real edit runs against real files in
// temporary folders, with the disclaim switch off and on (a recording stand-in for the helper, as in task-dir-fs.test.ts).

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-settings-edit-")));
const PINNED: Record<string, string | undefined> = {
  HOME: path.join(ROOT, "home"),
  CLAUDE_CONFIG_DIR: path.join(ROOT, "claude-default"),
  CODEX_HOME: path.join(ROOT, "codex"),
  AGETOR_DATA_DIR: path.join(ROOT, "data"),
  // Git's own user files: an ignore rule of the developer's would answer for the repository.
  XDG_CONFIG_HOME: path.join(ROOT, "xdg"),
  AGETOR_DISCLAIM_BIN: undefined,
};
const SAVED = Object.keys(PINNED).map((k) => [k, process.env[k]] as const);
for (const [k, v] of Object.entries(PINNED)) {
  if (v === undefined) delete process.env[k];
  else {
    process.env[k] = v;
    mkdirSync(v, { recursive: true });
  }
}

const { disclaimEnabled, getDisclaimSwitch, setDisclaimSwitch } = await import("../disclaim.ts");
const { makeSettingsEdit } = await import("./settings-edit.ts");
const { amendBackup, loadBackup, settingsFileIo, withSettingsPathLock, withSettingsPathLocks } = await import("./settings-files.ts");
const { rmTestRoot } = await import("../test-data-dir.ts");
const { ExtError } = await import("./types.ts");
import type { SettingsFileIo } from "./settings-files.ts";
import type { AccountWrite, AccountWriteOptions, SettingsEditOp, SettingsTarget } from "./types.ts";
import type { Harness } from "../../shared/types.ts";

const WIN = process.platform === "win32";
const savedSwitch = getDisclaimSwitch();

afterAll(() => {
  setDisclaimSwitch(savedSwitch);
  for (const [k, v] of SAVED) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTestRoot(ROOT, path.join(ROOT, "data"));
});

const stubLog = path.join(ROOT, "disclaim.log");
const stubBin = path.join(ROOT, "disclaim-stub.sh");
writeFileSync(stubBin, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${stubLog}'\nexec "$@"\n`);
chmodSync(stubBin, 0o755);

function disclaim(on: boolean): void {
  if (on) process.env.AGETOR_DISCLAIM_BIN = stubBin;
  else delete process.env.AGETOR_DISCLAIM_BIN;
  setDisclaimSwitch(on);
  writeFileSync(stubLog, "");
}

/** The stand-in for the helper only takes part on macOS, where disclaiming exists. */
const MODES = process.platform === "darwin" ? [false, true] : [false];

let dir: string;
let dataDir: string;
let project: string;
let account: string;
/** What happened around the account lock, in order. */
let accountLog: string[];
/** The account a change asked for on `key` is written to. */
let writeAccountOf: Record<string, string>;
let n = 0;

beforeEach(() => {
  disclaim(false);
  dir = path.join(ROOT, `case-${++n}`);
  dataDir = path.join(dir, "data");
  project = path.join(dir, "project");
  account = path.join(dir, "account");
  for (const d of [dataDir, project, account]) mkdirSync(d, { recursive: true });
  accountLog = [];
  writeAccountOf = {};
});
afterEach(() => disclaim(false));

/** What the stand-in's copy to the stack answers, and whether the stack copies settings. */
let copyMade: boolean;
let mirrorsSettings: boolean;
beforeEach(() => {
  copyMade = true;
  mirrorsSettings = true;
});

async function locked<T>(harnessId: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>, opts?: AccountWriteOptions): Promise<T> {
  const writeAccount = writeAccountOf[harnessId] ?? harnessId;
  accountLog.push(`lock ${writeAccount}`);
  try {
    await opts?.refuses?.({ writeAccount, members: [], mirrorsSettings });
    return await fn({ writeAccount, members: [], mirrorsSettings });
  } finally {
    accountLog.push(`mirror ${writeAccount}`);
  }
}
const accountWrite: AccountWrite = Object.assign(
  <T>(harnessId: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>) => locked(harnessId, fn),
  {
    check: async () => {},
    withCopy: async <T>(harnessId: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>, opts?: AccountWriteOptions) =>
      ({ result: await locked(harnessId, fn, opts), copied: copyMade, stacked: true, kept: [] }),
  },
);

function harness(id: string): Harness | null {
  if (id === "first") return { id, kind: "claude-code", home: account, env: {} } as unknown as Harness;
  if (id === "second") return { id, kind: "claude-code", home: path.join(dir, "account-2"), env: {} } as unknown as Harness;
  if (id === "builtin") return { id, kind: "claude-code", home: null, env: {} } as unknown as Harness;
  if (id === "other-kind") return { id, kind: "codex", home: account, env: {} } as unknown as Harness;
  return null;
}

function editor(io?: SettingsFileIo) {
  return makeSettingsEdit({ accountWrite, getHarness: async (id) => harness(id), dataDir, ...(io ? { io } : {}) });
}

const USER: SettingsTarget = { kind: "user", harnessId: "first" };
const userFile = () => path.join(account, "settings.json");
const localFile = () => path.join(project, ".claude", "settings.local.json");
const projectFile = () => path.join(project, ".claude", "settings.json");
const target = (kind: "local" | "local-worktree" | "project"): SettingsTarget => ({ kind, folder: project });

function seed(file: string, content: unknown): string {
  mkdirSync(path.dirname(file), { recursive: true });
  const text = typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`;
  writeFileSync(file, text);
  return text;
}
const json = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
const text = (file: string) => readFileSync(file, "utf8");

const ALLOW = (rule: string): SettingsEditOp => ({ kind: "rule-add", behavior: "allow", rule });

async function refusal(work: Promise<unknown>): Promise<InstanceType<typeof ExtError>> {
  try {
    await work;
  } catch (e) {
    expect(e).toBeInstanceOf(ExtError);
    return e as InstanceType<typeof ExtError>;
  }
  throw new Error("expected a refusal");
}

function backups(): string[] {
  const base = path.join(dataDir, "claude-ext-backups");
  if (!existsSync(base)) return [];
  return readdirSync(base).flatMap((h) => readdirSync(path.join(base, h)).map((f) => path.join(base, h, f)));
}

describe.skipIf(WIN)("the four targets", () => {
  for (const on of MODES) {
    test(`each names its own file, and every project file is reached through the helper only (disclaim ${on ? "on" : "off"})`, async () => {
      disclaim(on);
      expect(disclaimEnabled()).toBe(on);
      const e = editor();
      await e.edit(USER, ALLOW("Read"));
      expect(text(stubLog).includes("/bin/cat")).toBe(false);
      await e.edit(target("local"), ALLOW("Bash"));
      await e.edit(target("project"), ALLOW("Edit"));
      await e.edit(target("local-worktree"), { kind: "rule-remove", behavior: "allow", rule: "Bash" });
      expect(json(userFile())).toEqual({ permissions: { allow: ["Read"] } });
      expect(json(projectFile())).toEqual({ permissions: { allow: ["Edit"] } });
      expect(json(localFile())).toEqual({ permissions: { allow: [] } });
      expect(text(stubLog).split("\n").filter(Boolean).length > 0).toBe(on);
      expect((await e.read(USER)).path).toBe(userFile());
      expect((await e.read(target("project"))).path).toBe(projectFile());
      expect((await e.read(target("local"))).path).toBe(localFile());
    });
  }

  test("a write into a project folder is one that a closing of the folder waits for; an account's is not", async () => {
    const folders: (string | undefined)[] = [];
    let open = 0;
    const e = makeSettingsEdit({
      accountWrite, getHarness: async (id) => harness(id), dataDir,
      io: { ...settingsFileIo, write: async (file, text) => (file.kind !== "user" && expect(open).toBe(1), settingsFileIo.write(file, text)) },
      during: async (folder, work) => {
        folders.push(folder);
        open += 1;
        try {
          return await work();
        } finally {
          open -= 1;
        }
      },
    });
    await e.edit(USER, ALLOW("Read"));
    const { backupId } = await e.edit(target("project"), ALLOW("Edit"));
    await e.undo(backupId!);
    expect(folders).toEqual([project, project]);
  });

  test("user: the edit runs in the account lock, on the account that lock names, and the built-in account uses the process's config dir", async () => {
    writeAccountOf.second = "first";
    await editor().edit({ kind: "user", harnessId: "second" }, ALLOW("Read"));
    expect(json(userFile())).toEqual({ permissions: { allow: ["Read"] } });
    expect(existsSync(path.join(dir, "account-2"))).toBe(false);
    expect(accountLog).toEqual(["lock first", "mirror first"]);

    const config = path.join(dir, "process-config");
    const saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = config;
    try {
      await editor().edit({ kind: "user", harnessId: "builtin" }, ALLOW("Read"));
    } finally {
      process.env.CLAUDE_CONFIG_DIR = saved;
    }
    expect(json(path.join(config, "settings.json"))).toEqual({ permissions: { allow: ["Read"] } });
    expect(statSync(path.join(config, "settings.json")).mode & 0o777).toBe(0o600);
  });

  test("a project file takes no account lock", async () => {
    await editor().edit(target("project"), ALLOW("Read"));
    expect(accountLog).toEqual([]);
  });

  test("an unknown account, another kind of account, a relative folder, an unknown target and a folder that is gone are refused", async () => {
    const e = editor();
    expect((await refusal(e.edit({ kind: "user", harnessId: "gone" }, ALLOW("Read")))).code).toBe("not-found");
    expect((await refusal(e.edit({ kind: "user", harnessId: "other-kind" }, ALLOW("Read")))).code).toBe("invalid");
    expect((await refusal(e.edit({ kind: "local", folder: "project" }, ALLOW("Read")))).code).toBe("invalid");
    expect((await refusal(e.edit({ kind: "managed", folder: project } as never, ALLOW("Read")))).code).toBe("invalid");
    const gone = path.join(dir, "gone");
    expect((await refusal(e.edit({ kind: "local", folder: gone }, ALLOW("Read")))).code).toBe("not-found");
    expect(existsSync(gone)).toBe(false);
  });
});

describe.skipIf(WIN)("reading strictly", () => {
  for (const on of MODES) {
    test(`a symbolic link at an account's settings.json is refused by edit, read and undo, and left alone (disclaim ${on ? "on" : "off"})`, async () => {
      const e = editor();
      const { backupId } = await e.edit(USER, ALLOW("Read"));
      const real = path.join(dir, "dotfiles-settings.json");
      const original = text(userFile());
      writeFileSync(real, original);
      rmSync(userFile());
      symlinkSync(real, userFile());
      disclaim(on);
      for (const work of [() => e.edit(USER, ALLOW("Bash")), () => e.read(USER), () => e.undo(backupId!)]) {
        const err = await refusal(work());
        expect(err.code).toBe("ext-settings-symlink");
        expect(err.message).toContain(userFile());
        expect(err.extra).toEqual({ path: userFile() });
      }
      expect(lstatSync(userFile()).isSymbolicLink()).toBe(true);
      expect(text(real)).toBe(original);
    });
  }

  for (const on of MODES) {
    test(`a project file that is a link is refused by edit and undo and never replaced; read follows it (disclaim ${on ? "on" : "off"})`, async () => {
      const e = editor();
      for (const [kind, file] of [["local", localFile()], ["local-worktree", localFile()], ["project", projectFile()]] as const) {
        disclaim(false);
        rmSync(file, { force: true });
        const { backupId } = await e.edit(target(kind), ALLOW("Read"));
        const real = path.join(dir, `shared-${kind}.json`);
        const original = text(file);
        writeFileSync(real, original);
        rmSync(file);
        symlinkSync(real, file);
        disclaim(on);
        for (const work of [() => e.edit(target(kind), ALLOW("Bash")), () => e.undo(backupId!)]) {
          const err = await refusal(work());
          expect(err.code).toBe("ext-settings-symlink");
          expect(err.extra).toEqual({ path: file });
        }
        expect((await e.read(target(kind))).json).toEqual({ permissions: { allow: ["Read"] } });
        expect(text(real)).toBe(original);
        // A dangling link: there is nothing to read, and still a link to keep.
        rmSync(real);
        expect((await refusal(e.edit(target(kind), ALLOW("Bash")))).code).toBe("ext-settings-symlink");
        expect(lstatSync(file).isSymbolicLink()).toBe(true);
        expect(existsSync(real)).toBe(false);
      }
    });

    test(`a linked .claude folder is refused by edit, undo and remove, the file it leads to is left alone, and read follows it (disclaim ${on ? "on" : "off"})`, async () => {
      const e = editor();
      const local = target("local");
      const { backupId } = await e.edit(local, ALLOW("Read"));
      const shared = path.join(dir, "shared");
      mkdirSync(shared);
      const file = path.join(shared, "settings.local.json");
      const before = seed(file, { permissions: { allow: ["Read"] } });
      rmSync(path.join(project, ".claude"), { recursive: true });
      symlinkSync(shared, path.join(project, ".claude"));
      disclaim(on);
      for (const work of [
        () => e.edit(local, ALLOW("Bash")),
        () => e.edit(local, { kind: "rule-remove", behavior: "allow", rule: "Read" }),
        () => e.undo(backupId!),
      ]) {
        const err = await refusal(work());
        expect(err.code).toBe("ext-settings-symlink");
        expect(err.extra).toEqual({ path: localFile() });
      }
      expect(text(file)).toBe(before);
      expect(readdirSync(shared)).toEqual(["settings.local.json"]);
      // `linked` is not on the shared type yet: rules.ts reads it where it is given.
      expect((await e.read(local)) as unknown).toEqual({ exists: true, json: { permissions: { allow: ["Read"] } }, path: localFile(), linked: true });
      // The project's file in the same folder is behind the same link.
      expect((await refusal(e.edit(target("project"), ALLOW("Bash")))).code).toBe("ext-settings-symlink");
      expect(existsSync(path.join(shared, "settings.json"))).toBe(false);
    });

    test(`a project folder reached through a link is edited, and a project file keeps its permission bits (disclaim ${on ? "on" : "off"})`, async () => {
      // As /tmp on macOS: the link is above the folder, and `.claude` is the real folder's own.
      const via = path.join(dir, "via");
      symlinkSync(dir, via);
      const linked = { kind: "local", folder: path.join(via, "project") } as const;
      const before = seed(localFile(), { a: 1 });
      chmodSync(localFile(), 0o600);
      disclaim(on);
      const { backupId } = await editor().edit(linked, ALLOW("mcp__my-server__*"));
      expect(json(localFile())).toEqual({ a: 1, permissions: { allow: ["mcp__my-server__*"] } });
      expect(statSync(localFile()).mode & 0o777).toBe(0o600);
      expect((await editor().read(linked)) as { linked?: boolean }).not.toHaveProperty("linked");
      await editor().undo(backupId!);
      expect(text(localFile())).toBe(before);
      expect(statSync(localFile()).mode & 0o777).toBe(0o600);
    });
  }

  test("a file that is not strict JSON is refused and unchanged, with none of its text in the message", async () => {
    const e = editor();
    for (const bad of ["{ // a comment\n}", '{"a": 1,}', "{ SECRETVALUE", "[1]", "null", '"x"']) {
      seed(userFile(), bad);
      const err = await refusal(e.edit(USER, ALLOW("Read")));
      expect(err.code).toBe("ext-settings-unparsable");
      expect(err.extra).toEqual({ path: userFile() });
      expect(err.message).not.toContain("SECRETVALUE");
      expect(text(userFile())).toBe(bad);
      expect(await e.read(USER)).toEqual({ exists: true, json: null, path: userFile() });
    }
    expect(backups()).toEqual([]);
  });

  test("a value or an order that could not be written back is refused, and read still answers", async () => {
    const e = editor();
    const cases: [string, string][] = [
      ['{"big": 12345678901234567890}', "rounded"],
      ['{"small": 0.12345678901234567891}', "rounded"],
      ['{"huge": 1e999}', "rounded"],
      ['{"env": {"A": "1", "B": "2", "A": "3"}}', '"A" twice'],
      ['{"list": [{"k": 1, "k": 1}]}', '"k" twice'],
      ['{"env": {"b": 1, "10": 2}}', "order"],
    ];
    for (const [bad, why] of cases) {
      seed(userFile(), bad);
      const err = await refusal(e.edit(USER, ALLOW("Read")));
      expect(err.code).toBe("ext-settings-unparsable");
      expect(err.message).toContain(why);
      expect(text(userFile())).toBe(bad);
      expect((await e.read(USER)).json).not.toBeNull();
    }
    writeFileSync(userFile(), Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d])); // {"a":"<0xff>"}
    expect((await refusal(e.edit(USER, ALLOW("Read")))).message).toContain("UTF-8");
  });

  test("values that only look risky are edited: the same key in two places, escapes, brackets in text, numbers with another spelling", async () => {
    const doc = '{"a": {"x": 1.0, "y": 1e3, "z": -0.5}, "b": {"x": "{\\"x\\": 1, \\"x\\": 2}", "\\\\": "\\"12345678901234567890"}, "2": 2, "c": [1, 2, 0.1, 1E-7, 1e21]}';
    // "2" first: the order JavaScript writes, so nothing moves.
    const ordered = doc.replace('"2": 2, ', "").replace("{", '{"2": 2, ');
    seed(userFile(), ordered);
    await editor().edit(USER, ALLOW("Read"));
    expect(json(userFile())).toEqual({ ...JSON.parse(ordered), permissions: { allow: ["Read"] } });
    expect(Object.keys(json(userFile()))).toEqual(["2", "a", "b", "c", "permissions"]);
  });

  test("a missing, empty or blank file is no settings; a byte order mark is kept", async () => {
    const e = editor();
    expect(await e.read(USER)).toEqual({ exists: false, json: {}, path: userFile() });
    const fresh = '{\n  "permissions": {\n    "allow": [\n      "Read"\n    ]\n  }\n}\n';
    for (const blank of [null, "", " \n\t\n"]) {
      rmSync(userFile(), { force: true });
      if (blank !== null) {
        seed(userFile(), blank);
        expect(await e.read(USER)).toEqual({ exists: true, json: {}, path: userFile() });
      }
      const { backupId } = await e.edit(USER, ALLOW("Read"));
      expect(text(userFile())).toBe(fresh);
      await e.undo(backupId!);
      expect(existsSync(userFile()) ? text(userFile()) : null).toBe(blank);
    }
    seed(userFile(), '\uFEFF{\n  "model": "x"\n}\n');
    await e.edit(USER, ALLOW("Read"));
    expect(text(userFile()).startsWith('\uFEFF{\n  "model": "x",')).toBe(true);
  });

  test("a file that cannot be read is refused, never replaced: a folder, a file over the limit", async () => {
    const e = editor();
    mkdirSync(userFile());
    expect((await refusal(e.edit(USER, ALLOW("Read")))).code).toBe("ext-settings-unparsable");
    const big = `{"a": "${"x".repeat(1024 * 1024)}"}`;
    seed(projectFile(), big);
    expect((await refusal(e.edit(target("project"), ALLOW("Read")))).code).toBe("ext-settings-unparsable");
    expect(text(projectFile())).toBe(big);
    expect((await refusal(e.read(target("project")))).code).toBe("ext-settings-unparsable");
  });
});

describe.skipIf(WIN)("writing the same file back", () => {
  const DOC = {
    $schema: "https://example.com/schema.json",
    zeta: { nested: [1, 2, { deep: null }], empty: {}, none: [] },
    permissions: { defaultMode: "plan", deny: ["Read(./.env)"], allow: ["Bash(ls)", "Read"], unknownList: ["kept"] },
    alpha: "é \u2028 ✓",
  };

  for (const [name, indent, eol, tail] of [
    ["4 spaces, no final newline", "    ", "\n", ""],
    ["2 spaces, final newline", "  ", "\n", "\n"],
    ["tabs, CRLF", "\t", "\r\n", "\r\n"],
    ["one line", "", "\n", "\n"],
  ] as const) {
    test(`unknown keys, order and layout come back byte-identical outside the entry: ${name}`, async () => {
      const layout = (d: unknown) => JSON.stringify(d, null, indent).replaceAll("\n", eol) + tail;
      seed(userFile(), layout(DOC));
      const e = editor();
      await e.edit(USER, ALLOW("Bash(npm test *)"));
      const entry = indent ? `,${eol}${indent.repeat(3)}"Bash(npm test *)"` : ',"Bash(npm test *)"';
      expect(text(userFile()).split(entry)).toHaveLength(2);
      expect(text(userFile()).replace(entry, "")).toBe(layout(DOC));
      await e.edit(USER, { kind: "rule-remove", behavior: "allow", rule: "Bash(npm test *)" });
      expect(text(userFile())).toBe(layout(DOC));
    });
  }

  test("a layout nobody's serializer writes is normalized, with the same keys, order and values", async () => {
    seed(userFile(), '{\n  "model": "x",\n  "permissions": { "deny": ["Read"], "allow": ["Bash"] },\n  "n": 1.0\n}\n');
    await editor().edit(USER, { kind: "rule-add", behavior: "allow", rule: "Edit" });
    expect(text(userFile())).toBe(`${JSON.stringify({ model: "x", permissions: { deny: ["Read"], allow: ["Bash", "Edit"] }, n: 1 }, null, 2)}\n`);
  });
});

describe.skipIf(WIN)("rules, folders and skills", () => {
  test("a file with only permissions.deny gets allow, and deny is untouched", async () => {
    seed(userFile(), { permissions: { deny: ["Read(./.env)"] } });
    expect((await editor().edit(USER, ALLOW(" Bash(git status) "))).changed).toBe(true);
    expect(text(userFile())).toBe(`${JSON.stringify({ permissions: { deny: ["Read(./.env)"], allow: ["Bash(git status)"] } }, null, 2)}\n`);
  });

  test("removing the last rule leaves an empty list; every copy of a rule goes; a rule Claude would reject can be removed", async () => {
    seed(userFile(), { permissions: { allow: ["Bash()", "Bash()"], ask: ["Bash()"] } });
    await editor().edit(USER, { kind: "rule-remove", behavior: "allow", rule: "Bash()" });
    expect(json(userFile())).toEqual({ permissions: { allow: [], ask: ["Bash()"] } });
  });

  test("a change the file already holds writes nothing and saves nothing", async () => {
    const before = seed(userFile(), {
      permissions: { allow: ["Bash"], additionalDirectories: ["../docs"] },
      skillOverrides: { review: "off" },
      hooks: { Stop: [{ hooks: [{ type: "command", command: "a" }] }] },
    });
    const same = { event: "Stop", matcher: "", config: { command: "a", type: "command" } };
    for (const op of [
      ALLOW("Bash"),
      { kind: "folder-add", folder: "../docs" },
      { kind: "skill-state", name: "review", state: "off" },
      { kind: "skill-state", name: "not-there", state: "on" },
      { kind: "hook-add", entry: same },
      { kind: "hook-update", expect: same, next: same },
    ] as SettingsEditOp[]) {
      expect(await editor().edit(USER, op)).toEqual({ backupId: null, changed: false, copied: true });
    }
    expect(text(userFile())).toBe(before);
    expect(backups()).toEqual([]);
    // "On" in an account with no settings file must not make one.
    rmSync(userFile());
    await editor().edit(USER, { kind: "skill-state", name: "x", state: "on" });
    expect(existsSync(userFile())).toBe(false);
  });

  test("a rule Claude's parser rejects, and every malformed edit, is refused before any lock", async () => {
    const hook = { event: "Stop", matcher: "", config: { type: "command", command: "a" } };
    for (const op of [
      ALLOW("Bash()"), ALLOW("Bash(a) extra"), ALLOW(""), ALLOW("Bash(a\nb)"),
      { kind: "rule-add", behavior: "maybe", rule: "Bash" },
      { kind: "folder-add", folder: " " }, { kind: "folder-add", folder: "/a\n/b" },
      { kind: "skill-state", name: "", state: "off" }, { kind: "skill-state", name: "x", state: "sometimes" },
      { kind: "hook-add", entry: { ...hook, event: "" } }, { kind: "hook-add", entry: { ...hook, config: {} } },
      { kind: "hook-add", entry: { ...hook, matcher: 1 } }, { kind: "hook-add", entry: { ...hook, config: [] } },
      { kind: "hook-update", expect: hook }, { kind: "hook-remove" },
      { kind: "set", path: "model", value: "x" },
    ] as unknown as SettingsEditOp[]) {
      expect((await refusal(editor().edit(USER, op))).code).toBe("invalid");
    }
    expect(accountLog).toEqual([]);
    expect(existsSync(userFile())).toBe(false);
  });

  test("a refused rule says why Claude would not take it, and a rule with parentheses inside its pattern is taken", async () => {
    const err = await refusal(editor().edit(USER, ALLOW("Bash()")));
    expect(err.message).toBe("Claude would not accept that rule. The parentheses are empty. Write a pattern in them, or the tool's name alone.");
    for (const rule of ["Bash(echo $((1+1)))", "Bash(npm run (build))"]) {
      expect((await editor().edit(USER, ALLOW(rule))).changed).toBe(true);
    }
    expect(json(userFile())).toEqual({ permissions: { allow: ["Bash(echo $((1+1)))", "Bash(npm run (build))"] } });
  });

  test("removing something that is not there is not-found, in an existing file and in a missing one", async () => {
    const removals: SettingsEditOp[] = [
      { kind: "rule-remove", behavior: "deny", rule: "Bash" },
      { kind: "folder-remove", folder: "/nope" },
      { kind: "hook-remove", expect: { event: "Stop", matcher: "", config: { type: "command", command: "x" } } },
      { kind: "hook-update", expect: { event: "Stop", matcher: "", config: {} }, next: { event: "Stop", matcher: "", config: { type: "command" } } },
    ];
    for (const op of removals) expect((await refusal(editor().edit(USER, op))).code).toBe("not-found");
    expect(existsSync(userFile())).toBe(false);
    const before = seed(userFile(), { permissions: { allow: ["Bash"] } });
    for (const op of removals) expect((await refusal(editor().edit(USER, op))).code).toBe("not-found");
    expect(text(userFile())).toBe(before);
  });

  test("folders go in permissions.additionalDirectories", async () => {
    const e = editor();
    await e.edit(target("local"), { kind: "folder-add", folder: "/srv/a" });
    await e.edit(target("local"), { kind: "folder-add", folder: "~/b" });
    await e.edit(target("local"), { kind: "folder-remove", folder: "/srv/a" });
    expect(json(localFile())).toEqual({ permissions: { additionalDirectories: ["~/b"] } });
  });

  test("skill states are set in skillOverrides, on removes the entry, and a name every object has is an ordinary name", async () => {
    const e = editor();
    for (const [name, state] of [["review", "off"], ["deploy", "name-only"], ["review", "user-invocable-only"], ["__proto__", "off"], ["constructor", "off"]] as const) {
      expect((await e.edit(USER, { kind: "skill-state", name, state })).changed).toBe(true);
    }
    expect(Object.entries(json(userFile()).skillOverrides as object)).toEqual([
      ["review", "user-invocable-only"], ["deploy", "name-only"], ["__proto__", "off"], ["constructor", "off"],
    ]);
    await e.edit(USER, { kind: "skill-state", name: "review", state: "on" });
    await e.edit(USER, { kind: "skill-state", name: "__proto__", state: "on" });
    expect(Object.keys(json(userFile()).skillOverrides as object)).toEqual(["deploy", "constructor"]);
  });

  test("a key that holds something else than Claude writes there is refused, not replaced", async () => {
    for (const [doc, op] of [
      [{ permissions: [] }, ALLOW("Bash")],
      [{ permissions: { allow: "Bash" } }, ALLOW("Edit")],
      [{ skillOverrides: "none" }, { kind: "skill-state", name: "x", state: "off" }],
      [{ hooks: { Stop: {} } }, { kind: "hook-add", entry: { event: "Stop", matcher: "", config: { type: "command" } } }],
    ] as [unknown, SettingsEditOp][]) {
      const before = seed(userFile(), doc);
      expect((await refusal(editor().edit(USER, op))).code).toBe("ext-settings-unparsable");
      expect(text(userFile())).toBe(before);
    }
  });
});

describe.skipIf(WIN)("a backup account's own file, and the stack's copy", () => {
  const OWN: SettingsTarget = { kind: "own", harnessId: "second" };
  const ownFile = () => path.join(dir, "account-2", "settings.json");
  const hook = { event: "Stop", matcher: "", config: { type: "command", command: "own-hook" } };

  function ownEditor(locks: string[]) {
    return makeSettingsEdit({
      accountWrite,
      getHarness: async (id) => harness(id),
      dataDir,
      lockAccount: async (id, fn) => {
        locks.push(`lock ${id}`);
        try {
          return await fn();
        } finally {
          locks.push(`unlock ${id}`);
        }
      },
    });
  }

  test("an entry is removed or changed in the account's own file, in its own lock, with no copy, and undone there", async () => {
    const before = seed(ownFile(), { permissions: { allow: ["Read", "Bash(own *)"] }, hooks: { Stop: [{ hooks: [hook.config] }] }, skillOverrides: {} });
    const locks: string[] = [];
    const e = ownEditor(locks);
    const removed = await e.edit(OWN, { kind: "rule-remove", behavior: "allow", rule: "Bash(own *)" });
    expect(removed).toMatchObject({ changed: true, copied: true });
    const next = { ...hook, config: { type: "command", command: "changed" } };
    const updated = await e.edit(OWN, { kind: "hook-update", expect: hook, next });
    const skill = await e.edit(OWN, { kind: "skill-state", name: "notes", state: "off" });
    expect(json(ownFile())).toEqual({ permissions: { allow: ["Read"] }, hooks: { Stop: [{ hooks: [next.config] }] }, skillOverrides: { notes: "off" } });
    expect(accountLog).toEqual([]);
    expect(locks).toEqual(["lock second", "unlock second", "lock second", "unlock second", "lock second", "unlock second"]);
    for (const b of [skill, updated, removed]) await e.undo(b.backupId!);
    expect(text(ownFile())).toBe(before);
    expect(locks.length).toBe(12);
    expect(accountLog).toEqual([]);
  });

  test("nothing is added to one account of a stack alone", async () => {
    const before = seed(ownFile(), { permissions: { allow: ["Read"] } });
    const locks: string[] = [];
    for (const op of [ALLOW("Edit"), { kind: "folder-add", folder: "/x" }, { kind: "hook-add", entry: hook }] as SettingsEditOp[]) {
      expect((await refusal(ownEditor(locks).edit(OWN, op))).code).toBe("invalid");
    }
    expect(text(ownFile())).toBe(before);
    expect(locks).toEqual([]);
  });

  test("copied is true only when the copy to the stack was made, and safe mode copies skill switches alone", async () => {
    expect((await editor().edit(USER, ALLOW("Read"))).copied).toBe(true);
    copyMade = false;
    expect((await editor().edit(USER, ALLOW("Edit"))).copied).toBe(false);
    copyMade = true;
    mirrorsSettings = false;
    expect((await editor().edit(USER, ALLOW("Write"))).copied).toBe(false);
    expect((await editor().edit(USER, { kind: "skill-state", name: "notes", state: "off" })).copied).toBe(true);
    // A repository's file belongs to no account.
    expect((await editor().edit(target("project"), ALLOW("Read"))).copied).toBe(true);
  });
});

describe.skipIf(WIN)("hooks", () => {
  const cmd = (command: string, more: Record<string, unknown> = {}) => ({ type: "command", command, ...more });
  const at = (event: string, matcher: string, config: Record<string, unknown>) => ({ event, matcher, config });

  test("add joins the group with the same matcher, else makes one; a group with keys of its own is not joined", async () => {
    seed(userFile(), { hooks: { PreToolUse: [{ matcher: "Bash", custom: true, hooks: [cmd("z")] }, { matcher: "Bash", hooks: [cmd("a")] }] } });
    const e = editor();
    await e.edit(USER, { kind: "hook-add", entry: at("PreToolUse", "Bash", cmd("b")) });
    await e.edit(USER, { kind: "hook-add", entry: at("PreToolUse", "", cmd("c")) });
    await e.edit(USER, { kind: "hook-add", entry: at("Stop", "", cmd("d")) });
    expect(json(userFile()).hooks).toEqual({
      PreToolUse: [
        { matcher: "Bash", custom: true, hooks: [cmd("z")] },
        { matcher: "Bash", hooks: [cmd("a"), cmd("b")] },
        { hooks: [cmd("c")] },
      ],
      Stop: [{ hooks: [cmd("d")] }],
    });
  });

  test("a missing matcher and an empty one are the same, for add and for remove", async () => {
    seed(userFile(), { hooks: { Stop: [{ matcher: "", hooks: [cmd("a")] }], Notification: [{ hooks: [cmd("b")] }] } });
    const e = editor();
    await e.edit(USER, { kind: "hook-add", entry: at("Stop", "", cmd("c")) });
    await e.edit(USER, { kind: "hook-remove", expect: at("Notification", "", cmd("b")) });
    expect(json(userFile()).hooks).toEqual({ Stop: [{ matcher: "", hooks: [cmd("a"), cmd("c")] }] });
  });

  test("removing takes the emptied group and then the emptied event, nothing else", async () => {
    seed(userFile(), { hooks: { Stop: [{ hooks: [cmd("a"), cmd("b")] }, { matcher: "x", hooks: [cmd("c")] }], PreCompact: [{ hooks: [] }] }, z: 1 });
    const e = editor();
    const steps: [string, string, unknown][] = [
      ["", "a", [{ hooks: [cmd("b")] }, { matcher: "x", hooks: [cmd("c")] }]],
      ["", "b", [{ matcher: "x", hooks: [cmd("c")] }]],
      ["x", "c", undefined],
    ];
    for (const [matcher, command, left] of steps) {
      await e.edit(USER, { kind: "hook-remove", expect: at("Stop", matcher, cmd(command)) });
      expect((json(userFile()).hooks as Record<string, unknown>).Stop).toEqual(left);
    }
    expect(json(userFile())).toEqual({ hooks: { PreCompact: [{ hooks: [] }] }, z: 1 });
  });

  test("update keeps the hook's place, changes a matcher it has to itself in place, and moves it otherwise", async () => {
    seed(userFile(), { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [cmd("a"), cmd("b"), cmd("c")] }, { matcher: "Edit", note: "mine", hooks: [cmd("d")] }] } });
    const e = editor();
    const update = (expectEntry: ReturnType<typeof at>, next: ReturnType<typeof at>) => e.edit(USER, { kind: "hook-update", expect: expectEntry, next });
    await update(at("PreToolUse", "Bash", cmd("b")), at("PreToolUse", "Bash", cmd("B", { timeout: 5 })));
    await update(at("PreToolUse", "Edit", cmd("d")), at("PreToolUse", "Write", cmd("d")));
    await update(at("PreToolUse", "Bash", cmd("a")), at("PreToolUse", "Write", cmd("a")));
    await update(at("PreToolUse", "Bash", cmd("c")), at("PostToolUse", "Bash", cmd("c")));
    expect(json(userFile()).hooks).toEqual({
      PreToolUse: [
        { matcher: "Bash", hooks: [cmd("B", { timeout: 5 })] },
        { matcher: "Write", note: "mine", hooks: [cmd("d")] },
        { matcher: "Write", hooks: [cmd("a")] },
      ],
      PostToolUse: [{ matcher: "Bash", hooks: [cmd("c")] }],
    });
    await update(at("PostToolUse", "Bash", cmd("c")), at("PostToolUse", "", cmd("c")));
    expect((json(userFile()).hooks as Record<string, unknown>).PostToolUse).toEqual([{ hooks: [cmd("c")] }]);
  });

  test("an entry that differs from the one expected is ext-changed, and one whose matcher has no hooks is not-found", async () => {
    const before = seed(userFile(), { hooks: { Stop: [{ hooks: [cmd("now", { timeout: 9 })] }] } });
    const e = editor();
    for (const op of [
      { kind: "hook-remove", expect: at("Stop", "", cmd("now")) },
      { kind: "hook-update", expect: at("Stop", "", cmd("then")), next: at("Stop", "", cmd("new")) },
    ] as SettingsEditOp[]) expect((await refusal(e.edit(USER, op))).code).toBe("ext-changed");
    expect((await refusal(e.edit(USER, { kind: "hook-remove", expect: at("Stop", "x", cmd("now", { timeout: 9 })) }))).code).toBe("not-found");
    expect(text(userFile())).toBe(before);
    // The order of a config's keys is not a difference.
    await e.edit(USER, { kind: "hook-remove", expect: at("Stop", "", { timeout: 9, command: "now", type: "command" }) });
    expect(json(userFile())).toEqual({ hooks: {} });
  });
});

describe.skipIf(WIN)("a change made meanwhile", () => {
  /** Changes the file right after the first `times` reads of an edit's first half. The very first read is the look before the question. */
  function meddler(times: number): SettingsFileIo & { reads: number } {
    let left = times;
    const io = {
      ...settingsFileIo,
      reads: 0,
      async readForEdit(file: Parameters<SettingsFileIo["read"]>[0]) {
        const got = await settingsFileIo.readForEdit(file);
        if (io.reads++ % 2 === 1 && left > 0) {
          left--;
          seed(file.path, { other: left });
        }
        return got;
      },
    };
    return io;
  }

  test("once: the edit starts again from the new text", async () => {
    seed(userFile(), { other: "old" });
    const io = meddler(1);
    await editor(io).edit(USER, ALLOW("Bash"));
    expect(json(userFile())).toEqual({ other: 0, permissions: { allow: ["Bash"] } });
    expect(io.reads).toBe(5);
  });

  test("twice: ext-settings-conflict, the other writer's text stays and nothing is saved", async () => {
    const err = await refusal(editor(meddler(2)).edit(USER, ALLOW("Bash")));
    expect(err.code).toBe("ext-settings-conflict");
    expect(err.extra).toEqual({ path: userFile() });
    expect(json(userFile())).toEqual({ other: 0 });
    expect(backups()).toEqual([]);
  });

  test("two edits of one file at once both land, also when they name its folder differently", async () => {
    const alias = path.join(dir, "alias");
    symlinkSync(project, alias);
    const rules = Array.from({ length: 8 }, (_, i) => `Bash(cmd${i})`);
    await Promise.all(rules.map((r, i) => editor().edit({ kind: "project", folder: i % 2 ? alias : project }, ALLOW(r))));
    expect(((json(projectFile()).permissions as Record<string, string[]>).allow ?? []).sort()).toEqual(rules);
  });

  test("an edit waits for whoever holds the file's path lock", async () => {
    seed(projectFile(), { v: 1 });
    let release!: () => void;
    let entered!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const holder = withSettingsPathLock(projectFile(), async () => { entered(); await gate; });
    await inside;
    let done = false;
    const waiting = editor().edit(target("project"), ALLOW("Bash")).then(() => { done = true; });
    // The same edit of another file finishes meanwhile, so this one would have too.
    await editor().edit(target("local"), ALLOW("Bash"));
    expect(done).toBe(false);
    expect(json(projectFile())).toEqual({ v: 1 });
    release();
    await Promise.all([holder, waiting]);
    expect(json(projectFile())).toEqual({ v: 1, permissions: { allow: ["Bash"] } });
  });
});

describe("the lock of several files", () => {
  test("two callers that name the same files the other way round both finish, one after the other, and one file's own lock waits for them", async () => {
    const [a, b] = [path.join(project, "a", "x.json"), path.join(project, "b", "x.json")];
    const log: string[] = [];
    const work = (name: string) => async () => {
      log.push(`${name} in`);
      await Bun.sleep(5);
      log.push(`${name} out`);
    };
    await Promise.all([withSettingsPathLocks([a, b], work("ab")), withSettingsPathLocks([b, a, b], work("ba")), withSettingsPathLock(b, work("b")), withSettingsPathLock(a, work("a"))]);
    expect(log.length).toBe(8);
    const span = (name: string) => [log.indexOf(`${name} in`), log.indexOf(`${name} out`)] as const;
    for (const [one, other] of [["ab", "ba"], ["ab", "a"], ["ab", "b"], ["ba", "a"], ["ba", "b"]] as const) {
      const [[in1, out1], [in2, out2]] = [span(one), span(other)];
      expect(out1 < in2 || out2 < in1).toBe(true);
    }
  });
});

describe.skipIf(WIN)("originals and undo", () => {
  test("an edit saves the old text in a 0700 folder and a 0600 file, and undo puts it back byte for byte", async () => {
    const before = seed(userFile(), '{ "permissions": {"allow": ["Bash"]} }');
    const e = editor();
    const { backupId, changed } = await e.edit(USER, ALLOW("Read"));
    expect(changed).toBe(true);
    const [file, ...more] = backups();
    expect(more).toEqual([]);
    expect(statSync(file!).mode & 0o777).toBe(0o600);
    for (const d of [path.dirname(file!), path.dirname(path.dirname(file!))]) expect(statSync(d).mode & 0o777).toBe(0o700);
    expect(JSON.parse(text(file!))).toMatchObject({ before, path: userFile(), target: USER });
    accountLog = [];
    await e.undo(backupId!);
    expect(text(userFile())).toBe(before);
    expect(accountLog).toEqual(["lock first", "mirror first"]);
    // Undone already: the file no longer holds what the edit wrote.
    expect((await refusal(e.undo(backupId!))).code).toBe("ext-settings-conflict");
  });

  test("the folder is 0700 also when it was there with wider rights", async () => {
    const base = path.join(dataDir, "claude-ext-backups");
    mkdirSync(base);
    chmodSync(base, 0o755);
    await editor().edit(USER, ALLOW("Read"));
    expect(statSync(base).mode & 0o777).toBe(0o700);
  });

  for (const on of MODES) {
    test(`undo of an edit that created the file deletes it (disclaim ${on ? "on" : "off"})`, async () => {
      disclaim(on);
      const e = editor();
      for (const [t, file] of [[USER, userFile()], [target("local"), localFile()], [target("project"), projectFile()]] as const) {
        const { backupId } = await e.edit(t, ALLOW("Read"));
        expect(existsSync(file)).toBe(true);
        await e.undo(backupId!);
        expect(existsSync(file)).toBe(false);
      }
    });
  }

  test("undo refuses a file that changed after the edit, and one that is gone", async () => {
    const e = editor();
    seed(userFile(), { a: 1 });
    const { backupId } = await e.edit(USER, ALLOW("Read"));
    const later = `${text(userFile())} `;
    writeFileSync(userFile(), later);
    const err = await refusal(e.undo(backupId!));
    expect(err.code).toBe("ext-settings-conflict");
    expect(text(userFile())).toBe(later);
    rmSync(userFile());
    expect((await refusal(e.undo(backupId!))).code).toBe("ext-settings-conflict");
    expect(existsSync(userFile())).toBe(false);
  });

  test("only the edits after it stand in the way: undoing in reverse order walks all the way back", async () => {
    const before = seed(userFile(), { a: 1 });
    const e = editor();
    const first = await e.edit(USER, ALLOW("Read"));
    const second = await e.edit(USER, ALLOW("Edit"));
    expect((await refusal(e.undo(first.backupId!))).code).toBe("ext-settings-conflict");
    await e.undo(second.backupId!);
    await e.undo(first.backupId!);
    expect(text(userFile())).toBe(before);
  });

  test("the 21st original removes the oldest, per file", async () => {
    const e = editor();
    await e.edit(target("project"), ALLOW("Read"));
    const ids: string[] = [];
    for (let i = 0; i < 21; i++) ids.push((await e.edit(USER, ALLOW(`Bash(c${i})`))).backupId!);
    expect(new Set(ids).size).toBe(21);
    expect([...ids].sort()).toEqual(ids);
    expect(backups()).toHaveLength(21); // 20 of the account's file, 1 of the project's
    expect((await refusal(e.undo(ids[0]!))).code).toBe("not-found");
    for (const id of ids.slice(1).reverse()) await e.undo(id);
    expect(json(userFile())).toEqual({ permissions: { allow: ["Bash(c0)"] } });
  });

  test("an id that is not one of Agetor's names no file", async () => {
    const victim = seed(path.join(dataDir, "victim.json"), { target: USER, path: userFile(), before: "x", wrote: "y" });
    const hash = "a".repeat(32);
    for (const id of ["", "../victim", `${hash}-../../victim`, `${hash}-1`, `${hash}/1234567890123`, `${hash}-1234567890123\n`, null, {}]) {
      expect((await refusal(editor().undo(id as string))).code).toBe("invalid");
    }
    expect((await refusal(editor().undo(`${hash}-1234567890123`))).code).toBe("not-found");
    expect(text(path.join(dataDir, "victim.json"))).toBe(victim);
  });

  test("an original filed under another file's id, or rewritten to name another file, is not used", async () => {
    const e = editor();
    const { backupId } = await e.edit(target("project"), ALLOW("Read"));
    const [file] = backups();
    const good = JSON.parse(text(file!));
    const elsewhere = path.join(dir, "elsewhere");
    for (const bad of [
      { ...good, path: path.join(elsewhere, ".claude", "settings.json"), target: { kind: "project", folder: elsewhere } },
      { ...good, target: { kind: "managed", folder: project } },
      { ...good, before: 1 },
    ]) {
      writeFileSync(file!, JSON.stringify(bad));
      expect((await refusal(e.undo(backupId!))).code).toBe("not-found");
    }
    // The path is the right one but the target leads somewhere else.
    writeFileSync(file!, JSON.stringify({ ...good, target: { kind: "project", folder: elsewhere } }));
    expect((await refusal(e.undo(backupId!))).code).toBe("ext-changed");
    expect(existsSync(elsewhere)).toBe(false);
    expect(json(projectFile())).toEqual({ permissions: { allow: ["Read"] } });
  });

  test("what is added to a saved original is used only where the change can have written it", async () => {
    const e = editor();
    seed(userFile(), { a: 1 });
    const account = await e.edit(USER, ALLOW("Read"));
    const local = await e.edit(target("local"), ALLOW("Bash"));
    const [userNow, localNow] = [text(userFile()), text(localFile())];
    // An account's file is never put back as "the other file" of a repository's: only the account's own undo asks its stack.
    await amendBackup(dataDir, local.backupId!, { also: account.backupId! });
    expect((await refusal(e.undo(local.backupId!))).code).toBe("not-found");
    await amendBackup(dataDir, account.backupId!, { also: local.backupId! });
    expect((await refusal(e.undo(account.backupId!))).code).toBe("not-found");
    expect([text(userFile()), text(localFile())]).toEqual([userNow, localNow]);
    await expect(amendBackup(dataDir, "nope", {})).rejects.toThrow("not the id");
  });

  test("a repository's file gives no account's entry back, and a list that is not one is not used", async () => {
    const e = editor();
    const replaced = [{ harnessId: "first", file: "settings.json", key: "permissions", original: "x" }];
    const account = await e.edit(USER, ALLOW("Read"));
    const local = await e.edit(target("local"), ALLOW("Bash"));
    await amendBackup(dataDir, local.backupId!, { replaced });
    await amendBackup(dataDir, account.backupId!, { replaced: [...replaced, null] as never });
    for (const { backupId } of [local, account]) expect((await refusal(e.undo(backupId!))).code).toBe("not-found");
    // The accounts a change reached are read the same way.
    const [account2, local2] = [await e.edit(USER, ALLOW("Grep")), await e.edit(target("local"), ALLOW("Glob"))];
    await amendBackup(dataDir, account2.backupId!, { reached: ["second", null] as never });
    await amendBackup(dataDir, local2.backupId!, { reached: ["second"] });
    for (const { backupId } of [local2, account2]) expect((await refusal(e.undo(backupId!))).code).toBe("not-found");
    expect([json(userFile()), json(localFile())]).toEqual([{ permissions: { allow: ["Read", "Grep"] } }, { permissions: { allow: ["Bash", "Glob"] } }]);
  });

  test("the parts an undo gives back are kept with the original as they were; an earlier build's list has none, and parts that are not names are not used", async () => {
    const e = editor();
    const one = { harnessId: "second", file: "settings.json", key: "autoMode", original: "x" };
    const replaced = [{ ...one, parts: [["allow"], ["options", "a.b"]] }, one];
    const good = await e.edit(USER, ALLOW("Read"));
    await amendBackup(dataDir, good.backupId!, { replaced });
    expect(loadBackup(dataDir, good.backupId!).replaced).toEqual(replaced);
    // Taken for "no parts", they would give back the whole entry.
    for (const parts of [null, "allow", ["allow"], [["allow", 1]]]) {
      const { backupId } = await e.edit(USER, ALLOW(`Bash(${JSON.stringify(parts).length})`));
      await amendBackup(dataDir, backupId!, { replaced: [{ ...one, parts }] as never });
      expect((await refusal(e.undo(backupId!))).code).toBe("not-found");
    }
  });

  test("undo is refused when the account now takes its settings from another one", async () => {
    const e = editor();
    const { backupId } = await e.edit(USER, ALLOW("Read"));
    writeAccountOf.first = "second";
    expect((await refusal(e.undo(backupId!))).code).toBe("ext-changed");
    expect(json(userFile())).toEqual({ permissions: { allow: ["Read"] } });
    expect(existsSync(path.join(dir, "account-2"))).toBe(false);
  });

  test("a write that fails leaves the file and no original behind", async () => {
    const before = seed(userFile(), { a: 1 });
    const io: SettingsFileIo = { ...settingsFileIo, write: async () => { throw new Error("disk full"); } };
    await expect(editor(io).edit(USER, ALLOW("Read"))).rejects.toThrow("disk full");
    expect(text(userFile())).toBe(before);
    expect(backups()).toEqual([]);
  });
});

describe.skipIf(WIN)("git's exclude file", () => {
  function git(cwd: string, ...args: string[]): string {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, env: process.env as Record<string, string> });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString();
  }
  const LINE = "**/.claude/settings.local.json";
  const exclude = () => path.join(project, ".git", "info", "exclude");

  for (const on of MODES) {
    test(`a local file created here is excluded, keeping the file's own lines (disclaim ${on ? "on" : "off"})`, async () => {
      git(project, "init", "-q");
      mkdirSync(path.dirname(exclude()), { recursive: true });
      writeFileSync(exclude(), "# mine\n*.log"); // no final newline
      disclaim(on);
      const { backupId } = await editor().edit(target("local"), ALLOW("Read"));
      expect(text(exclude())).toBe(`# mine\n*.log\n${LINE}\n`);
      if (on) expect(text(stubLog)).toContain("git");
      disclaim(false);
      expect(git(project, "status", "--porcelain")).toBe("");
      await editor().undo(backupId!);
      await editor().edit(target("local"), ALLOW("Read"));
      expect(text(exclude())).toBe(`# mine\n*.log\n${LINE}\n`);
    });
  }

  test("from a linked worktree it is the repository's one exclude file, made when missing, whatever GIT_DIR says", async () => {
    git(project, "init", "-q");
    git(project, "commit", "-q", "--allow-empty", "-m", "c");
    const worktree = path.join(dir, "wt");
    git(project, "worktree", "add", "-q", worktree);
    rmSync(path.dirname(exclude()), { recursive: true, force: true });
    process.env.GIT_DIR = path.join(dir, "another.git");
    try {
      await editor().edit({ kind: "local-worktree", folder: worktree }, ALLOW("Read"));
    } finally {
      delete process.env.GIT_DIR;
    }
    expect(text(exclude())).toBe(`${LINE}\n`);
    expect(git(worktree, "status", "--porcelain")).toBe("");
  });

  test("nothing is added when git ignores the file already, when the file was there before, for the shared file, or outside a repository", async () => {
    git(project, "init", "-q");
    const was = existsSync(exclude()) ? text(exclude()) : null;
    const now = () => (existsSync(exclude()) ? text(exclude()) : null);
    await editor().edit(target("project"), ALLOW("Read"));
    expect(now()).toBe(was);
    writeFileSync(path.join(project, ".gitignore"), "settings.local.json\n");
    await editor().edit(target("local"), ALLOW("Read"));
    expect(now()).toBe(was);
    rmSync(path.join(project, ".gitignore"));
    await editor().edit(target("local"), ALLOW("Edit"));
    expect(now()).toBe(was);

    const plain = path.join(dir, "plain");
    mkdirSync(plain);
    expect((await editor().edit({ kind: "local", folder: plain }, ALLOW("Read"))).changed).toBe(true);
    expect(readdirSync(plain)).toEqual([".claude"]);
  });

  for (const on of MODES) {
    test(`an exclude file that is not UTF-8, or is a link, is left as it is and the edit still lands (disclaim ${on ? "on" : "off"})`, async () => {
      git(project, "init", "-q");
      mkdirSync(path.dirname(exclude()), { recursive: true });
      const latin1 = Buffer.from("caf\xe9.txt\n", "latin1");
      writeFileSync(exclude(), latin1);
      disclaim(on);
      const e = editor();
      const first = await e.edit(target("local"), ALLOW("Read"));
      expect(first.changed).toBe(true);
      expect(readFileSync(exclude()).equals(latin1)).toBe(true);
      await e.undo(first.backupId!);

      for (const real of [path.join(dir, "my-excludes"), path.join(dir, "nowhere")]) {
        rmSync(exclude());
        if (real.endsWith("my-excludes")) writeFileSync(real, "*.log\n");
        symlinkSync(real, exclude());
        const { backupId } = await e.edit(target("local"), ALLOW("Read"));
        expect(lstatSync(exclude()).isSymbolicLink()).toBe(true);
        expect(existsSync(real) ? text(real) : null).toBe(real.endsWith("my-excludes") ? "*.log\n" : null);
        await e.undo(backupId!);
      }
    });
  }

  for (const on of MODES) {
    test(`S2: an info folder that is a link is left alone: no file outside the repository is read or written (disclaim ${on ? "on" : "off"})`, async () => {
      git(project, "init", "-q");
      const outside = path.join(dir, "outside-info");
      for (const has of [true, false]) {
        rmSync(path.dirname(exclude()), { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
        mkdirSync(outside);
        if (has) writeFileSync(path.join(outside, "exclude"), "*.log\n");
        symlinkSync(outside, path.dirname(exclude()));
        disclaim(on);
        const { backupId, changed } = await editor().edit(target("local"), ALLOW("Read"));
        expect(changed).toBe(true);
        expect(readdirSync(outside)).toEqual(has ? ["exclude"] : []);
        if (has) expect(text(path.join(outside, "exclude"))).toBe("*.log\n");
        await editor().undo(backupId!);
        disclaim(false);
      }
    });
  }

  test("an exclude file that cannot be read does not fail the edit", async () => {
    git(project, "init", "-q");
    rmSync(exclude(), { force: true });
    mkdirSync(exclude(), { recursive: true });
    expect((await editor().edit(target("local"), ALLOW("Read"))).changed).toBe(true);
    expect(json(localFile())).toEqual({ permissions: { allow: ["Read"] } });
  });
});
