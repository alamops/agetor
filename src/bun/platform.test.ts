import { describe, expect, test } from "bun:test";
import path from "node:path";
import {
  IS_WINDOWS,
  expandHome,
  homeDir,
  pathListSeparator,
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
