import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { repairShortcutIcons, shortcutNeedsIcon } from "./windows-shortcuts.ts";

// The long form: a shortcut does not keep a short one like RUNNER~1.
const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "agetor-shortcuts-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("shortcutNeedsIcon", () => {
  const wide = (s: string) => Buffer.from(s, "utf16le");
  test("only a shortcut that names the launcher and not the .ico", () => {
    expect(shortcutNeedsIcon(wide("C:\\app\\bin\\launcher.exe"))).toBe(true);
    expect(shortcutNeedsIcon(wide("C:\\app\\bin\\launcher.exe C:\\app\\Resources\\app.ico"))).toBe(false);
    expect(shortcutNeedsIcon(wide("C:\\other\\tool.exe"))).toBe(false);
  });
});

test("nothing to repair starts no program", async () => {
  const dir = path.join(root, "empty");
  mkdirSync(dir);
  writeFileSync(path.join(dir, "Other.lnk"), Buffer.from("launcher.exe", "utf16le"));
  expect(await repairShortcutIcons({ launcher: "l", icon: "i", dirs: [dir, path.join(root, "missing")] })).toEqual([]);
});

describe.skipIf(process.platform !== "win32")("real shortcuts", () => {
  // Paths go in through the environment: a user name can hold an apostrophe.
  function powershell(script: string, vars: Record<string, string>): string {
    const r = Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...process.env, ...vars },
    });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  }
  const make = (file: string, target: string, icon: string) =>
    powershell(
      "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:T_FILE);$s.TargetPath=$env:T_TARGET;$s.IconLocation=$env:T_ICON;$s.Save()",
      { T_FILE: file, T_TARGET: target, T_ICON: icon },
    );
  const iconOf = (file: string) => 
    powershell("(New-Object -ComObject WScript.Shell).CreateShortcut($env:T_FILE).IconLocation", { T_FILE: file });

  test("points this install's shortcuts at the .ico and leaves every other one alone", async () => {
    const dir = path.join(root, "desktop");
    const bin = path.join(root, "it's the app", "bin");
    const otherBin = path.join(root, "other", "bin");
    for (const d of [dir, bin, otherBin]) mkdirSync(d, { recursive: true });
    const launcher = path.join(bin, "launcher.exe");
    const otherLauncher = path.join(otherBin, "launcher.exe");
    const icon = path.join(root, "it's the app", "Resources", "app.ico");
    writeFileSync(launcher, "");
    writeFileSync(otherLauncher, "");
    const ours = path.join(dir, "Agetor.lnk");
    const custom = path.join(dir, "Agetor custom.lnk");
    const customLauncher = path.join(dir, "Agetor custom launcher.lnk");
    const other = path.join(dir, "Agetor-canary.lnk");
    make(ours, launcher, launcher);
    make(custom, launcher, "C:\\Windows\\System32\\shell32.dll,3");
    make(customLauncher, launcher, `${otherLauncher},0`);
    make(other, otherLauncher, otherLauncher);

    await repairShortcutIcons({ launcher, icon, dirs: [dir] });
    expect(iconOf(ours).toLowerCase()).toBe(`${icon},0`.toLowerCase());
    expect(iconOf(custom).toLowerCase()).toContain("shell32.dll,3");
    expect(iconOf(customLauncher).toLowerCase()).toBe(`${otherLauncher},0`.toLowerCase());
    expect(iconOf(other).toLowerCase()).toContain("launcher.exe");
    // Repaired: the next launch reads the file and has nothing to do for it.
    expect(await repairShortcutIcons({ launcher, icon, dirs: [dir] })).not.toContain(ours);
  }, 60_000);
});
