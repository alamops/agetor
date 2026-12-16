import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import path from "node:path";
import { IS_WINDOWS } from "./platform.ts";
import {
  resolveNotifier,
  mayUseInstalledAppNotifier,
  buildNotifierArgs,
  buildTaskNotifierPostArgs,
  buildNotifierRemoveArgs,
  buildNotifierListArgs,
  resolveInstalledAppNotifier,
  notifierArgv,
  WINDOWS_INLINE_NOTIFIER,
  windowsInlineNotifierArgv,
  NOTIFIER_LIST_HEADER,
  notifierListAcked,
  notifierPostAcked,
  notifierRemoveAcked,
} from "./notifier.ts";

describe("buildNotifierArgs", () => {
  test("title only → --title + always-present empty --message", () => {
    expect(buildNotifierArgs({ title: "T" })).toEqual(["--title", "T", "--message", ""]);
  });

  test("body populates --message", () => {
    expect(buildNotifierArgs({ title: "T", body: "B" })).toEqual([
      "--title", "T", "--message", "B",
    ]);
  });

  test("subtitle appears only when provided", () => {
    expect(buildNotifierArgs({ title: "T", subtitle: "S" })).toEqual([
      "--title", "T", "--message", "", "--subtitle", "S",
    ]);
  });

  test("url appears only when provided", () => {
    expect(buildNotifierArgs({ title: "T", url: "agetor://task/abc" })).toEqual([
      "--title", "T", "--message", "", "--url", "agetor://task/abc",
    ]);
  });

  test("silent:true adds --silent", () => {
    expect(buildNotifierArgs({ title: "T", silent: true })).toEqual([
      "--title", "T", "--message", "", "--silent",
    ]);
  });

  test("silent:false does NOT add --silent (sound plays)", () => {
    expect(buildNotifierArgs({ title: "T", silent: false })).toEqual([
      "--title", "T", "--message", "",
    ]);
  });

  test("silent:undefined does NOT add --silent", () => {
    expect(buildNotifierArgs({ title: "T", silent: undefined })).toEqual([
      "--title", "T", "--message", "",
    ]);
  });

  test("full combo keeps fixed order: title, message, subtitle, url, silent", () => {
    expect(
      buildNotifierArgs({
        title: "T",
        body: "B",
        subtitle: "S",
        url: "agetor://task/abc",
        silent: true,
      }),
    ).toEqual([
      "--title", "T",
      "--message", "B",
      "--subtitle", "S",
      "--url", "agetor://task/abc",
      "--silent",
    ]);
  });

  test("full combo with the dedupe flags appends them after the original order", () => {
    expect(
      buildNotifierArgs({
        title: "T",
        body: "B",
        subtitle: "S",
        url: "agetor://task/abc",
        silent: true,
        id: "agetor.task.abc",
        kind: "waiting",
        urgency: "needs-you",
        soundOver: ["quiet", "unknown"],
      }),
    ).toEqual([
      "--title", "T",
      "--message", "B",
      "--subtitle", "S",
      "--url", "agetor://task/abc",
      "--silent",
      "--id", "agetor.task.abc",
      "--kind", "waiting",
      "--urgency", "needs-you",
      "--sound-over", "quiet",
      "--sound-over", "unknown",
    ]);
  });

  test("an empty soundOver adds no --sound-over", () => {
    expect(buildNotifierArgs({ title: "T", id: "x", soundOver: [] })).toEqual([
      "--title", "T", "--message", "", "--id", "x",
    ]);
  });
});

describe("buildTaskNotifierPostArgs", () => {
  test("a needs-you kind sounds over quiet and unknown entries", () => {
    expect(
      buildTaskNotifierPostArgs({ title: "T", body: "B", taskId: "t1", kind: "blocked" }),
    ).toEqual([
      "--title", "T",
      "--message", "B",
      "--url", "agetor://task/t1",
      "--id", "agetor.task.t1",
      "--kind", "blocked",
      "--urgency", "needs-you",
      "--sound-over", "quiet",
      "--sound-over", "unknown",
    ]);
  });

  test("a quiet kind never sounds over a delivered entry", () => {
    expect(
      buildTaskNotifierPostArgs({ title: "T", subtitle: "S", silent: true, taskId: "t2", kind: "succeeded" }),
    ).toEqual([
      "--title", "T",
      "--message", "",
      "--subtitle", "S",
      "--url", "agetor://task/t2",
      "--silent",
      "--id", "agetor.task.t2",
      "--kind", "succeeded",
      "--urgency", "quiet",
    ]);
  });

  test("no kind stores no kind and posts as quiet", () => {
    expect(buildTaskNotifierPostArgs({ title: "T", taskId: "t3" })).toEqual([
      "--title", "T",
      "--message", "",
      "--url", "agetor://task/t3",
      "--id", "agetor.task.t3",
      "--urgency", "quiet",
    ]);
  });

  test("the task id is percent-encoded in the url but verbatim in the id", () => {
    const args = buildTaskNotifierPostArgs({ title: "T", taskId: "a/b" });
    expect(args).toContain("agetor://task/a%2Fb");
    expect(args).toContain("agetor.task.a/b");
  });
});

describe("buildNotifierRemoveArgs / buildNotifierListArgs", () => {
  test("unconditional remove targets the id and the old-style url", () => {
    expect(buildNotifierRemoveArgs({ id: "agetor.task.t1", url: "agetor://task/t1" })).toEqual([
      "--remove", "--id", "agetor.task.t1", "--url", "agetor://task/t1",
    ]);
  });

  test("conditional remove adds one --if-kind per kind", () => {
    expect(
      buildNotifierRemoveArgs({ id: "agetor.task.t1", url: "agetor://task/t1", ifKinds: ["waiting", "blocked"] }),
    ).toEqual([
      "--remove", "--id", "agetor.task.t1", "--url", "agetor://task/t1",
      "--if-kind", "waiting",
      "--if-kind", "blocked",
    ]);
  });

  test("list mode is a single flag", () => {
    expect(buildNotifierListArgs()).toEqual(["--list"]);
  });
});

describe("resolveInstalledAppNotifier", () => {
  const ENV_VAR = "AGETOR_NOTIFIER_BIN";
  let original: string | undefined;

  beforeEach(() => {
    original = process.env[ENV_VAR];
  });
  afterEach(() => {
    if (original === undefined) delete process.env[ENV_VAR];
    else process.env[ENV_VAR] = original;
  });

  test("the env override wins and is returned verbatim", () => {
    process.env[ENV_VAR] = "/custom/notifier";
    expect(resolveInstalledAppNotifier()).toBe("/custom/notifier");
  });

  const SUFFIX = path.join("Contents", "Resources", "app", "bin", "AgetorNotifier.app", "Contents", "MacOS", "notifier");

  test("prefers /Applications over ~/Applications", () => {
    delete process.env[ENV_VAR];
    const seen: string[] = [];
    const expected = path.join("/Applications", "Agetor.app", SUFFIX);
    const r = resolveInstalledAppNotifier({ home: "/Users/someone", exists: (p) => { seen.push(p); return true; } });
    expect(r).toBe(expected);
    expect(seen).toEqual([expected]);
  });

  test("falls back to ~/Applications/Agetor.app", () => {
    delete process.env[ENV_VAR];
    const home = "/Users/someone";
    const applications = path.join(home, "Applications");
    const r = resolveInstalledAppNotifier({ home, exists: (p) => p.startsWith(`${applications}${path.sep}`) });
    expect(r).toBe(path.join(applications, "Agetor.app", SUFFIX));
  });

  test("null when neither location holds the helper", () => {
    delete process.env[ENV_VAR];
    expect(resolveInstalledAppNotifier({ home: "/Users/someone", exists: () => false })).toBeNull();
  });

  test("the override wins over the seams too", () => {
    process.env[ENV_VAR] = "/custom/notifier";
    expect(resolveInstalledAppNotifier({ home: "/h", exists: () => true })).toBe("/custom/notifier");
  });
});

describe("resolveNotifier", () => {
  const ENV_VAR = "AGETOR_NOTIFIER_BIN";
  let original: string | undefined;

  // Snapshot/restore only inside before/afterEach — mutating process.env at a
  // bun-test file's top level leaks into sibling test files.
  beforeEach(() => {
    original = process.env[ENV_VAR];
  });
  afterEach(() => {
    if (original === undefined) delete process.env[ENV_VAR];
    else process.env[ENV_VAR] = original;
  });

  test("returns the env override verbatim (not existence-checked)", () => {
    process.env[ENV_VAR] = "/custom/path/to/notifier";
    expect(resolveNotifier()).toBe("/custom/path/to/notifier");
  });

  test("override wins over any bundled/dev resolution", () => {
    process.env[ENV_VAR] = "/override/wins";
    expect(resolveNotifier()).toBe("/override/wins");
  });

  test("without an override, resolves to the helper exe path or null", () => {
    delete process.env[ENV_VAR];
    const r = resolveNotifier();
    // Environment-dependent (the bundled path only exists in the packaged
    // .app; the dev path only after `bun run vendor:notifier`), so assert the
    // shape: either null or the AgetorNotifier.app inner executable.
    expect(
      r === null
        || r.endsWith(path.join("AgetorNotifier.app", "Contents", "MacOS", "notifier"))
        || (IS_WINDOWS && r === WINDOWS_INLINE_NOTIFIER),
    ).toBe(true);
  });
});

describe.skipIf(IS_WINDOWS)("resolveNotifier: installed-app fallback gate", () => {
  const none = () => false;
  const installed = () => "/Applications/Agetor.app/installed/notifier";

  test("a dev / worktree core (no login-item launch, no opt-in) never falls back to the release app's helper", () => {
    expect(resolveNotifier({ env: {}, exists: none, installedApp: installed })).toBeNull();
    expect(resolveNotifier({ env: { AGETOR_LAUNCHED_BY: "cli" }, exists: none, installedApp: installed })).toBeNull();
    expect(resolveNotifier({ env: { AGETOR_NOTIFIER_USE_INSTALLED_APP: "0" }, exists: none, installedApp: installed })).toBeNull();
  });

  test("a login-item core falls back to the installed app's helper", () => {
    expect(resolveNotifier({ env: { AGETOR_LAUNCHED_BY: "login-item" }, exists: none, installedApp: installed })).toBe(
      "/Applications/Agetor.app/installed/notifier",
    );
  });

  test("AGETOR_NOTIFIER_USE_INSTALLED_APP=1 is an explicit opt-in", () => {
    expect(resolveNotifier({ env: { AGETOR_NOTIFIER_USE_INSTALLED_APP: "1" }, exists: none, installedApp: installed })).toBe(
      "/Applications/Agetor.app/installed/notifier",
    );
  });

  test("the bundled or vendor helper still wins over the installed app, for any core", () => {
    expect(
      resolveNotifier({ env: { AGETOR_LAUNCHED_BY: "login-item" }, exists: (p) => p.includes("vendor"), installedApp: installed }),
    ).toContain("vendor");
  });

  test("the override wins regardless of the gate", () => {
    expect(resolveNotifier({ env: { AGETOR_NOTIFIER_BIN: "/o" }, exists: none, installedApp: installed })).toBe("/o");
  });

  test("mayUseInstalledAppNotifier reads the environment", () => {
    expect(mayUseInstalledAppNotifier({})).toBe(false);
    expect(mayUseInstalledAppNotifier({ AGETOR_LAUNCHED_BY: "login-item" })).toBe(true);
    expect(mayUseInstalledAppNotifier({ AGETOR_NOTIFIER_USE_INSTALLED_APP: "1" })).toBe(true);
  });
});

describe("helper acks", () => {
  test("list: the header must be the first line", () => {
    expect(notifierListAcked(`${NOTIFIER_LIST_HEADER}\n`)).toBe(true);
    expect(notifierListAcked(`${NOTIFIER_LIST_HEADER}\nagetor://task/a\n`)).toBe(true);
    expect(notifierListAcked("")).toBe(false);
    expect(notifierListAcked(`agetor://task/a\n${NOTIFIER_LIST_HEADER}\n`)).toBe(false);
  });

  test("remove: a `removed <n>` line", () => {
    expect(notifierRemoveAcked("removed 0\n")).toBe(true);
    expect(notifierRemoveAcked("removed 3\n")).toBe(true);
    expect(notifierRemoveAcked("")).toBe(false);
    expect(notifierRemoveAcked("removed\n")).toBe(false);
  });

  test("post: `posted <id>` for exactly the requested id", () => {
    expect(notifierPostAcked("posted agetor.task.t1\n", "agetor.task.t1")).toBe(true);
    expect(notifierPostAcked("posted 3F2504E0-4F89\n", "agetor.task.t1")).toBe(false);
    expect(notifierPostAcked("", "agetor.task.t1")).toBe(false);
  });

  test("post: the ack may sit among other lines, but another task's id never counts", () => {
    expect(notifierPostAcked("some log line\nposted agetor.task.t1\n", "agetor.task.t1")).toBe(true);
    expect(notifierPostAcked("posted agetor.task.t10\n", "agetor.task.t1")).toBe(false);
    expect(notifierPostAcked("posted agetor.task.t1-extra\n", "agetor.task.t1")).toBe(false);
  });

  test("remove: the ack line may follow other output, but a count must be a whole line", () => {
    expect(notifierRemoveAcked("note\nremoved 2\n")).toBe(true);
    expect(notifierRemoveAcked("removed 2 entries\n")).toBe(false);
    expect(notifierRemoveAcked("not removed 2\n")).toBe(false);
  });
});

describe("notifierArgv", () => {
  test("a bare helper binary is run as-is", () => {
    expect(notifierArgv("/tmp/notifier", ["--title", "T"])).toEqual(["/tmp/notifier", "--title", "T"]);
  });

  test.skipIf(process.platform !== "win32")("a PowerShell helper runs under powershell.exe -File", () => {
    const argv = notifierArgv("C:\\app\\notifier.ps1", ["--title", "T"]);
    expect(argv[0]).toMatch(/powershell\.exe$/i);
    expect(argv.slice(0, 6)).toEqual([
      argv[0]!,
      "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
    ]);
    expect(argv.slice(6)).toEqual(["C:\\app\\notifier.ps1", "--title", "T"]);
  });

  test.skipIf(process.platform !== "win32")("the inline Windows helper embeds the script and its args", () => {
    const argv = notifierArgv(WINDOWS_INLINE_NOTIFIER, ["--title", "it's a title"]);
    expect(argv[0]).toMatch(/powershell\.exe$/i);
    expect(argv).toContain("-EncodedCommand");
    const encoded = argv[argv.indexOf("-EncodedCommand") + 1]!;
    const decoded = Buffer.from(encoded, "base64").toString("utf16le");
    expect(decoded).toContain(Buffer.from("it's a title", "utf8").toString("base64"));
    expect(decoded).toContain("Convert]::FromBase64String");
  });
});

describe("windowsInlineNotifierArgv (runs on every platform: it only builds the argv)", () => {
  /** The `-EncodedCommand` script the argv carries, and the args it decodes to. */
  function decodeCommand(argv: string[]): { command: string; args: string[] } {
    expect(argv).toContain("-EncodedCommand");
    const command = Buffer.from(argv[argv.indexOf("-EncodedCommand") + 1]!, "base64").toString("utf16le");
    const list = /\$a=@\(@\((.*?)\) \| ForEach-Object/.exec(command)?.[1] ?? "";
    const args = [...list.matchAll(/'([A-Za-z0-9+/=]*)'/g)].map((m) => Buffer.from(m[1]!, "base64").toString("utf8"));
    return { command, args };
  }

  // What an agent can put in a title or a body. PowerShell reads U+2018, U+2019, U+201A and U+201B as quotes like `'`.
  const hostile = [
    "it\u2019s done'; Start-Process calc; '",
    "\u2018x\u2019; Remove-Item -Recurse C:\\x; \u2018",
    "low\u201A nine\u201B quote",
    "$(Start-Process calc) and ${env:USERNAME} and `whoami` and `n",
    "line one\nline two\r\n'; calc #",
    '"; calc; "',
    "",
  ];

  test("no title or body is ever written into the command as text: the command holds no quote-like character, subexpression, backtick or line break of theirs, and the args decode back exactly", () => {
    const sent = ["--title", ...hostile, "--message", "ok"];
    const { command, args } = decodeCommand(windowsInlineNotifierArgv(sent));
    expect(args).toEqual(sent);
    // The script's own text is base64 too; what is left is the wrapper this module writes.
    for (const bad of ["\u2018", "\u2019", "\u201A", "\u201B", "$(", "${", "`", "\n", "\r", '"', "calc", "whoami", "Remove-Item"]) {
      expect(command.includes(bad)).toBe(false);
    }
    expect(command.match(/'/g)!.length % 2).toBe(0);
  });

  test("the argv is the fixed powershell prefix and one -EncodedCommand", () => {
    const argv = windowsInlineNotifierArgv(["--title", "T"]);
    expect(argv[0]).toMatch(/powershell\.exe$/i);
    expect(argv.slice(1, 6)).toEqual(["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]);
    expect(argv).toHaveLength(7);
  });
});
