/**
 * Gives the shortcuts an earlier installer made their icon.
 *
 * Electrobun's extractor puts "<app name>.lnk" on the desktop and in the Start menu and points both at the icon of
 * `launcher.exe`, which has none, so Windows shows its blank one. The installer corrects them (scripts/windows-installer-gui.cs),
 * but an in-app update does not run it, so the app looks once per launch. The look is two small file reads: PowerShell starts
 * only for a shortcut that still needs the change.
 */

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { childEnv, coreSpawn } from "./core-spawn.ts";

/** Where the extractor writes them. It does not follow a redirected desktop. */
export function shortcutDirs(env: Record<string, string | undefined> = process.env): string[] {
  const dirs: string[] = [];
  if (env.USERPROFILE) {
    dirs.push(
      path.join(env.USERPROFILE, "Desktop"),
      path.join(env.USERPROFILE, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs"),
    );
  }
  return dirs;
}

/** A .lnk keeps its icon path as UTF-16: ours still names the launcher and not the .ico. */
export function shortcutNeedsIcon(bytes: Uint8Array): boolean {
  const lnk = Buffer.from(bytes);
  return lnk.includes(Buffer.from("launcher.exe", "utf16le")) && !lnk.includes(Buffer.from("app.ico", "utf16le"));
}

/** Changes only a shortcut that starts this install's launcher and shows that launcher's icon, so an icon the user picked stays,
 *  another program's launcher.exe included. */
const REPAIR_SCRIPT = `
$shell = New-Object -ComObject WScript.Shell
foreach ($file in $files) {
  $lnk = $shell.CreateShortcut($file)
  if ($lnk.TargetPath -ine $launcher) { continue }
  $from = $lnk.IconLocation -replace ',-?[0-9]+$', ''
  if ($from -and $from -ine $launcher) {
    if ([IO.Path]::GetFileName($from) -ine 'launcher.exe') { continue }
    if ([IO.Path]::IsPathRooted($from) -and (Test-Path -LiteralPath $from)) { continue }
  }
  $lnk.IconLocation = "$icon,0"
  $lnk.Save()
}
`;

export function shortcutRepairArgv(files: readonly string[], launcher: string, icon: string): string[] {
  // Paths go in as base64: PowerShell also ends a string at typographic quotes, which a user name may hold.
  const text = (s: string) =>
    `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(s, "utf8").toString("base64")}'))`;
  const script =
    `$launcher = ${text(launcher)}\n$icon = ${text(icon)}\n$files = @(${files.map((f) => `(${text(f)})`).join(",")})\n` + REPAIR_SCRIPT;
  return [
    path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64"),
  ];
}

/** Best-effort; resolves to the shortcuts it handed to PowerShell. */
export async function repairShortcutIcons(o: { launcher: string; icon: string; dirs?: readonly string[] }): Promise<string[]> {
  const files: string[] = [];
  for (const dir of o.dirs ?? shortcutDirs()) {
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      if (!/^agetor.*\.lnk$/i.test(name)) continue;
      const file = path.join(dir, name);
      const bytes = await readFile(file).catch(() => null);
      if (bytes && shortcutNeedsIcon(bytes)) files.push(file);
    }
  }
  if (files.length === 0) return files;
  const proc = coreSpawn(shortcutRepairArgv(files, o.launcher, o.icon), {
    env: childEnv(),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    windowsHide: true,
  });
  await proc.exited;
  return files;
}
