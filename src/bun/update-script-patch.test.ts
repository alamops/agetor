// N4: the Windows update script's comment (patches/electrobun@*.patch) says what the script waits for. The path check waits for
// every program of this app's folder; the fallback, for a check that could not run, can only wait by image name, and it waits for
// `launcher.exe` alone. The comment has to say so. Read from the patch file, so it holds before `bun install` applies it.

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";

const patch = readFileSync(path.join(import.meta.dir, "..", "..", "patches", "electrobun@1.18.1.patch"), "utf8");
/** The update script as the patched source holds it: the hunk's kept and added lines, from its first comment to `:waitdone`. */
const source = patch
  .split("\n")
  .filter((l) => l.startsWith("+") || l.startsWith(" "))
  .map((l) => l.slice(1));
const script = source.slice(source.indexOf(":: agetor-update-wait-by-app-folder"), source.indexOf(":waitdone") + 1);
const comment = script
  .filter((l) => l.startsWith("::"))
  .map((l) => l.slice(2).trim())
  .join(" ");
/** The image names the fallback waits for: the `tasklist` lines after the path check's two exits. */
const fallback = script
  .slice(script.indexOf("if %errorlevel% EQU 0 goto waitdone") + 1, script.indexOf("goto waitdone"))
  .flatMap((l) => /IMAGENAME eq ([^"]+)"/.exec(l)?.[1] ?? []);

describe("the update script's comment matches what it waits for (N4)", () => {
  test("the fallback waits for launcher.exe only", () => {
    expect(script.length).toBeGreaterThan(5);
    expect(fallback).toEqual(["launcher.exe"]);
  });

  test("the comment says the fallback waits for launcher.exe only and not for this app's bun.exe or helpers", () => {
    expect(comment).toContain("the fallback waits for launcher.exe only");
    expect(comment).toContain(`not for this app's bun.exe or "bun Helper*.exe"`);
  });

  test("the comment keeps the batch and template-literal characters out", () => {
    // The script is a JavaScript template literal: a backtick or `${` in a comment would end or interpolate it.
    for (const line of script.filter((l) => l.startsWith("::"))) expect(line).not.toMatch(/`|\$\{|\\/);
  });
});
