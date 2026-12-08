/**
 * Cross-platform argv for "run this agent once, redirect its stdio to files".
 *
 * POSIX hosts keep the drivers' long-standing `sh -c` scripts byte-identical
 * (they also source a pipeline env file, unset variables and append a trailing
 * exit code). Windows has no `/bin/sh`; the same semantics are carried by the
 * `run-capture.ts` helper, which psmux hosts in its ConPTY session. The argv
 * array reaches the child directly, so spaces, quotes, `%`, `&` and `^` in a
 * prompt or path never go through cmd.exe parsing.
 */

import { existsSync } from "node:fs";
import path from "node:path";
import { IS_WINDOWS } from "./platform.ts";
import { directWindowsArgv } from "./windows-command.ts";

export interface CaptureCommandInput {
  /** The agent command; `argv[0]` is the executable. */
  argv: readonly string[];
  /** Where stdout goes (truncated unless `appendStdout`). */
  stdoutPath: string;
  /** Where stderr goes. Omitted or equal to stdoutPath means "same file". */
  stderrPath?: string;
  /** Append stdout instead of truncating (OpenCode's relaunch shares a log). */
  appendStdout?: boolean;
  /** File delivered on stdin (codex/copilot prompts). */
  stdinPath?: string;
  /** `export KEY='value'` file to load and then delete (pipeline MCP). */
  envFile?: string;
  /** Write the child's exit code here after it exits. */
  exitCodePath?: string;
  /** Variables to remove from the inherited environment. */
  unset?: readonly string[];
  /** Variables to remove only when their value is a classic `ghp_` token. */
  stripClassicTokens?: readonly string[];
  /** Extra argv after `<sh> -c <script>` on POSIX. Scripts that read `"$1"`,
   *  `"$2"` or `"$@"` (the OpenCode drivers) need this; codex/gemini scripts
   *  are self-contained. Ignored on Windows. */
  posixArgs?: readonly string[];
}

/**
 * The helper script the Windows branch executes. Four candidates, in order:
 *   1. the TypeScript source (dev, `bun test`, `bun run dev`);
 *   2. the packaged daemon copy next to the core (`Resources/app/daemon`);
 *   3. the packaged bun-side copy (`Resources/app/bun`);
 *   4. the repo's built vendor copy (a source checkout whose build ran).
 * The first existing path wins; the packaged path is returned as a
 * deterministic not-found fallback so a failure names the expected file.
 */
export function runCaptureHelperPath(): string {
  const source = path.join(import.meta.dir, "run-capture.ts");
  if (existsSync(source)) return source;
  const packagedDaemon = path.join(
    path.dirname(process.execPath), "..", "Resources", "app", "daemon", "run-capture.js",
  );
  if (existsSync(packagedDaemon)) return packagedDaemon;
  const packagedBun = path.join(
    path.dirname(process.execPath), "..", "Resources", "app", "bun", "run-capture.js",
  );
  if (existsSync(packagedBun)) return packagedBun;
  const vendor = path.join(process.cwd(), "vendor", "daemon", "run-capture.js");
  if (existsSync(vendor)) return vendor;
  return packagedDaemon;
}

/** The Windows helper invocation (exported for tests). */
export function buildWindowsCaptureArgv(input: CaptureCommandInput): string[] {
  const argv: string[] = [process.execPath, runCaptureHelperPath(), "--stdout", input.stdoutPath];
  if (input.stderrPath !== undefined) argv.push("--stderr", input.stderrPath);
  if (input.appendStdout) argv.push("--append");
  if (input.stdinPath !== undefined) argv.push("--stdin", input.stdinPath);
  if (input.exitCodePath !== undefined) argv.push("--exit-code", input.exitCodePath);
  if (input.envFile !== undefined) argv.push("--env-file", input.envFile);
  for (const name of input.unset ?? []) argv.push("--unset", name);
  for (const name of input.stripClassicTokens ?? []) argv.push("--strip-classic-token", name);
  // The helper spawns argv directly, so resolve a `.cmd` shim here too (the
  // same reason coreSpawn does).
  argv.push("--", ...directWindowsArgv(input.argv));
  return argv;
}

/** The POSIX tail; exported so its byte shape is testable from Windows too. */
export function buildPosixCaptureTail(input: CaptureCommandInput, posixScript: string): string[] {
  return ["sh", "-c", posixScript, ...(input.posixArgs ?? [])];
}

/**
 * The tmux `new-session` argv tail after `--`. POSIX keeps `posixScript`
 * (already built by the driver so its own tests pin every byte); Windows uses
 * the capture helper.
 */
export function buildCaptureTail(input: CaptureCommandInput, posixScript: string): string[] {
  return IS_WINDOWS
    ? buildWindowsCaptureArgv(input)
    : buildPosixCaptureTail(input, posixScript);
}
