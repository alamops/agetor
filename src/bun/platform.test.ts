import { describe, expect, test } from "bun:test";
import path from "node:path";
import {
  IS_WINDOWS,
  expandHome,
  homeDir,
  pathListSeparator,
  prependToPath,
  quoteWindowsArg,
  splitPathList,
  windowsCommandLine,
} from "./platform.ts";

describe("platform", () => {
  test("path lists use ; on Windows and : elsewhere", () => {
    expect(pathListSeparator()).toBe(IS_WINDOWS ? ";" : ":");
    expect(splitPathList(IS_WINDOWS ? "C:\\a;C:\\b" : "/a:/b")).toEqual(
      IS_WINDOWS ? ["C:\\a", "C:\\b"] : ["/a", "/b"],
    );
  });

  test("a folder goes in front of the PATH an environment already has", () => {
    const env: Record<string, string | undefined> = { ...{ PATH: "core", A: "1" }, ...{ PATH: "custom" } };
    prependToPath(env, "bin");
    expect(env).toEqual({ A: "1", PATH: `bin${pathListSeparator()}custom` });
    const empty: Record<string, string | undefined> = {};
    prependToPath(empty, "bin");
    expect(empty).toEqual({ PATH: "bin" });
  });

  test.skipIf(!IS_WINDOWS)("Path and PATH are one variable on Windows, and the later layer's value counts", () => {
    const env: Record<string, string | undefined> = { ...{ Path: "core" }, ...{ PATH: "custom" } };
    prependToPath(env, "bin");
    expect(env).toEqual({ PATH: "bin;custom" });
  });

  test.skipIf(!IS_WINDOWS)("a program started with that environment sees the folder first", () => {
    const env: Record<string, string | undefined> = { ...process.env };
    prependToPath(env, "C:\\agetor bin");
    const cmd = process.env.COMSPEC || "cmd.exe";
    const r = Bun.spawnSync([cmd, "/d", "/c", "echo %PATH%"], { env });
    expect(r.stdout.toString()).toStartWith("C:\\agetor bin;");
  });

  test("~ expands without touching a shell", () => {
    expect(expandHome("~")).toBe(homeDir());
    expect(expandHome("~/x")).toBe(path.join(homeDir(), "x"));
  });

  test("Windows argv quoting preserves spaces, quotes and trailing slashes", () => {
    expect(quoteWindowsArg("plain")).toBe("plain");
    expect(quoteWindowsArg("two words")).toBe('"two words"');
    expect(quoteWindowsArg('quote"x')).toBe('"quote\\"x"');
    expect(quoteWindowsArg("C:\\dir with space\\")).toBe('"C:\\dir with space\\\\"');
    expect(windowsCommandLine(["a b", 'c"d'])).toBe('"a b" "c\\"d"');
  });
});
