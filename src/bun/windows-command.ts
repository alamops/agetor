/**
 * Windows command resolution for npm/bun `.cmd` shims.
 *
 * Agent CLIs installed by npm (`claude`, `codex`, `gemini`, `opencode`, …) are
 * `.cmd` batch shims on Windows, not PE executables. Bun 1.4 refuses to pass
 * an argument containing a cmd.exe metacharacter to a `.cmd`/`.bat` (a
 * deliberate injection guard). That is fatal for a real prompt, which can
 * contain `"`, `%`, `&`, `|`, `<`, `>` and `^`. (An earlier build's psmux
 * launch had a second problem here: its `new-session` did not quote a command
 * path containing spaces; psmux is no longer started.)
 *
 * This module reads the shim (a small, stable npm-generated file), finds the
 * real tool it launches — an adjacent `.exe`, or `node <package>/cli.js` — and
 * returns argv that CreateProcess can start directly. The prompt then never
 * passes through cmd.exe parsing. If the shim is not one of the known shapes,
 * the original argv is returned unchanged: a simple command still works, and
 * an exotic shim fails the same way it would have without this module.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { IS_WINDOWS } from "./platform.ts";

/** Cap a shim read; npm-generated shims are < 4 KB, anything bigger is not ours. */
const SHIM_MAX_BYTES = 64 * 1024;

/** `%dp0%`/`%~dp0` expansion plus path normalization. */
function expandShimPath(token: string, dir: string): string {
  // `%dp0%`/`%~dp0` already includes a trailing separator. Shims write both
  // `%dp0%\node_modules\…` (which doubles it) and `%~dp0tool.js` (which would
  // otherwise concatenate the directory and file name); normalize both.
  const base = dir.endsWith("\\") || dir.endsWith("/") ? dir : `${dir}\\`;
  const withDir = token.replace(/%~?dp0%?/gi, base);
  return path.normalize(withDir);
}

let shimForTest: ((file: string) => string[] | null) | undefined;
/** Test seam: what a shim resolves to, so the rules around the rewrite can be checked off Windows. */
export function __setCmdShimForTest(resolve: ((file: string) => string[] | null) | undefined): void {
  shimForTest = resolve;
}

/**
 * Resolve a `.cmd`/`.bat` shim to the executable it would run, or `null` when
 * the file is unreadable / not a recognized shim.
 */
export function resolveCmdShim(file: string): string[] | null {
  if (shimForTest) return shimForTest(file);
  if (!IS_WINDOWS) return null;
  if (!/\.(?:cmd|bat)$/i.test(file)) return null;
  let text: string;
  try {
    const bytes = readFileSync(file);
    if (bytes.byteLength > SHIM_MAX_BYTES) return null;
    text = bytes.toString("utf8");
  } catch {
    return null;
  }
  const dir = path.dirname(file);
  // Every quoted path in the shim that names a runnable target. npm shims put
  // the real JS file last, bun's shim names its sibling bun.exe directly.
  const quoted = [...text.matchAll(/"([^"\r\n]+\.(?:exe|js|mjs|cjs))"/gi)]
    .map((m) => m[1]!.trim())
    .filter((p) => !p.includes("%") || /%~?dp0/i.test(p))
    .map((p) => expandShimPath(p, dir))
    .filter((p) => path.isAbsolute(p) && existsSync(p));
  if (quoted.length === 0) return null;

  const js = [...quoted].reverse().find((p) => /\.(?:js|mjs|cjs)$/i.test(p));
  if (js) {
    // An npm shim next to a bundled node.exe prefers it; otherwise the host's
    // `node` is the interpreter the shim itself would have used.
    const siblingNode = path.join(dir, "node.exe");
    const node = existsSync(siblingNode)
      ? siblingNode
      : Bun.which("node.exe", { PATH: process.env.PATH }) ?? Bun.which("node", { PATH: process.env.PATH });
    return node ? [node, js] : null;
  }
  const exe = quoted.find((p) => /\.exe$/i.test(p));
  return exe ? [exe] : null;
}

/** Replace a Windows `.cmd`/`.bat` head with the executable it launches. */
export function directWindowsArgv(argv: readonly string[]): string[] {
  if ((!IS_WINDOWS && !shimForTest) || argv.length === 0) return [...argv];
  const head = argv[0]!;
  const resolved = resolveCmdShim(head);
  return resolved ? [...resolved, ...argv.slice(1)] : [...argv];
}
