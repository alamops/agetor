/**
 * The one-shot CLI stubs: codex, gemini, copilot and OpenCode 1.x. Each is a real executable
 * script (`#!/usr/bin/env bun`) that a test or an e2e run starts as a child process, the way
 * the drivers start the real CLI: through `AGETOR_<KIND>_BIN`, or as `argv` of a driver.
 *
 *   kind        script            invoked as                                  prompt on
 *   codex       codex-stub.ts     codex exec --json ... [resume <id>] -       stdin
 *   gemini      gemini-stub.ts    gemini -m <m> --output-format stream-json   argv (-p)
 *                                 [--session-id|--resume <id>] ... -p <text>
 *   copilot     copilot-stub.ts   copilot --output-format json ...            stdin
 *                                 --session-id <id> --usage-output-file <f>
 *   opencode1   opencode1-stub.ts opencode run --format json --thinking ...   stdin
 *                                 [-s <id>]
 *
 * Scenario markers in the prompt text (the last marker wins; see stub-util.ts and each stub's
 * header for what each one does for that CLI):
 *   __stub_long__  __stub_permission__  __stub_error__  __stub_crash_<n>__  __stub_silent__
 *   __stub_hang__  __stub_linger__
 * Extras: gemini `__stub_untrusted__`, copilot `__stub_plan__`, opencode1 `__stub_presession_error__`.
 *
 * Environment: ONESHOT_STUB_LOG (one JSON line per invocation: kind, argv, cwd, stdin, env),
 * ONESHOT_STUB_STATE_DIR (where issued session ids are remembered), and for copilot
 * ONESHOT_STUB_COPILOT_IDENTITY=aws (the AWS binary the identity gate must reject).
 *
 * A stub never reaches a network, runs a real CLI or writes outside the folders the
 * environment names.
 */
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { OneshotKind } from "./stub-util.ts";

export {
  LONG_LINE_COUNT, parseScenario, STUB_MARKER_CRASH_PREFIX, STUB_MARKER_ERROR, STUB_MARKER_HANG, STUB_MARKER_LINGER, STUB_MARKER_LONG,
  STUB_MARKER_PERMISSION, STUB_MARKER_SILENT, type OneshotKind, type Scenario,
} from "./stub-util.ts";

export const ONESHOT_KINDS: readonly OneshotKind[] = ["codex", "gemini", "copilot", "opencode1"];

/** Absolute path of the stub script of `kind`. */
export function oneshotStubPath(kind: OneshotKind): string {
  return path.join(import.meta.dir, `${kind}-stub.ts`);
}

/** `[bun, script]`: the argv prefix that runs the stub (append the CLI's own arguments). */
export function oneshotStubArgv(kind: OneshotKind): string[] {
  return [process.execPath, oneshotStubPath(kind)];
}

/**
 * Write an executable `#!/bin/sh` shim in `dir` that runs the stub, and return its path: a value
 * for `AGETOR_CODEX_BIN`, `AGETOR_COPILOT_BIN` and the like (a bin must be one executable path).
 * The file name is the CLI's own (`codex`, `gemini`, `copilot`, `opencode`).
 */
export function writeOneshotShim(dir: string, kind: OneshotKind): string {
  const name = kind === "opencode1" ? "opencode" : kind;
  const file = path.join(dir, name);
  const q = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;
  writeFileSync(file, `#!/bin/sh\nexec ${q(process.execPath)} ${q(oneshotStubPath(kind))} "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}
