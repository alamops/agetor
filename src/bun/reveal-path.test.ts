import { describe, expect, test } from "bun:test";
import { linuxOpenParentArgv, linuxShowItemsArgv, revealPath } from "./reveal-path.ts";

describe("revealPath on Linux", () => {
  test("asks the file manager over D-Bus to select the item, as a file URL", () => {
    expect(linuxShowItemsArgv("/usr/bin/gdbus", "/home/a b/it's.txt")).toEqual([
      "/usr/bin/gdbus",
      "call",
      "--session",
      "--dest",
      "org.freedesktop.FileManager1",
      "--object-path",
      "/org/freedesktop/FileManager1",
      "--method",
      "org.freedesktop.FileManager1.ShowItems",
      "['file:///home/a%20b/it%27s.txt']",
      "",
    ]);
  });

  test("the fallback opens the parent folder", () => {
    expect(linuxOpenParentArgv("/usr/bin/xdg-open", "/home/me/repo/file.ts")).toEqual(["/usr/bin/xdg-open", "/home/me/repo"]);
  });

  test("a relative path never reaches a launcher", () => {
    expect(revealPath("-rf", "linux")).toBe(false);
    expect(revealPath("relative/x", "darwin")).toBe(false);
  });
});
