/**
 * Small platform primitives shared by the core's process, path and terminal
 * code. Agetor ships for macOS, Windows and Linux; every place that used to
 * assume a POSIX host (a `/bin/sh` child, a `:` PATH separator, a login-shell
 * probe, a binary named `claude`) funnels through here instead.
 *
 * Kept dependency-free (only `node:os` / `node:path`) so it can be imported by
 * the desktop core, the headless core and their tests without pulling in
 * Electrobun or a database.
 */

import { homedir } from "node:os";
import path from "node:path";

export const IS_WINDOWS = process.platform === "win32";
export const IS_MAC = process.platform === "darwin";
export const IS_LINUX = process.platform === "linux";

/** `;` on Windows, `:` everywhere else. */
export function pathListSeparator(): string {
  return IS_WINDOWS ? ";" : ":";
}

/** Split a PATH-style value on the host's separator (empty entries preserved). */
export function splitPathList(value: string): string[] {
  return value.split(pathListSeparator());
}

/** Join PATH-style entries with the host's separator, dropping blanks. */
export function joinPathList(entries: readonly string[]): string {
  return entries.filter((e) => e.length > 0).join(pathListSeparator());
}

/** Put `dir` first on the PATH of `env`, in place, keeping the PATH it already has. Windows ignores the case of the name: when
 *  layers merged into `env` spelled it differently (`Path`, `PATH`), the last one counts and one name is left. */
export function prependToPath(env: Record<string, string | undefined>, dir: string): void {
  const names = Object.keys(env).filter((k) => (IS_WINDOWS ? k.toUpperCase() : k) === "PATH");
  const current = names.length > 0 ? env[names[names.length - 1]!] : undefined;
  for (const name of names) delete env[name];
  env.PATH = joinPathList([dir, current ?? ""]);
}

/** The user's home directory (the value node considers one on every host). */
export function homeDir(): string {
  return homedir();
}

/** The platform's default command interpreter for an interactive shell. */
export function defaultTerminalShell(): string {
  if (IS_WINDOWS) return process.env.COMSPEC || "cmd.exe";
  return process.env.SHELL || "/bin/zsh";
}

/** argv for an interactive terminal shell in a PTY. */
export function defaultTerminalShellArgv(): string[] {
  if (IS_WINDOWS) return [defaultTerminalShell()];
  return [defaultTerminalShell(), "-l"];
}

/** argv for a non-interactive shell that runs `script`. */
export function shellArgv(script: string): string[] {
  if (IS_WINDOWS) return [process.env.COMSPEC || "cmd.exe", "/d", "/s", "/c", script];
  return ["/bin/sh", "-c", script];
}

/**
 * Quote one argument for a Windows command line parsed by CommandLineToArgvW
 * (cmd.exe's own parsing differs, so prefer spawning argv directly whenever
 * possible). Ported from the well-known MSVC `argv` quoting rules.
 */
export function quoteWindowsArg(arg: string): string {
  if (arg.length > 0 && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      backslashes += 1;
    } else if (ch === '"') {
      out += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      out += "\\".repeat(backslashes) + ch;
      backslashes = 0;
    }
  }
  out += "\\".repeat(backslashes * 2) + '"';
  return out;
}

/** Quote an argv array as one Windows command line. */
export function windowsCommandLine(argv: readonly string[]): string {
  return argv.map(quoteWindowsArg).join(" ");
}

/**
 * A command line for `cmd.exe /d /s /c` that runs `argv` and, on failure,
 * pauses so the window a user opened stays readable. Only used for terminal
 * windows a user opens, never for a core spawn.
 */
export function windowsPauseOnErrorCommandLine(argv: readonly string[]): string {
  const line = windowsCommandLine(argv);
  return `${line} || (echo. & echo Agetor could not run the command. & pause)`;
}

/** Normalize a path for display/transport where a POSIX slash is expected. */
export function toPosixPath(p: string): string {
  return IS_WINDOWS ? p.replace(/\\/g, "/") : p;
}

/** The current user's `~`-rooted path, expanded without invoking a shell. */
export function expandHome(p: string): string {
  if (p === "~") return homeDir();
  if (p.startsWith("~/") || (IS_WINDOWS && p.startsWith("~\\"))) return path.join(homeDir(), p.slice(2));
  return p;
}
