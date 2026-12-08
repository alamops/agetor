#!/usr/bin/env bun
/**
 * Cross-platform "run argv with file stdin/stdout/stderr" helper.
 *
 * The one-shot harness drivers (codex, gemini, copilot, OpenCode v1) used to
 * build a POSIX `sh -c` script that redirected stdio and wrote an exit-code
 * file. Windows has no `/bin/sh`, and `cmd.exe` quoting for arbitrary argv
 * (spaces, quotes, `%`, `&`, `^`) is a correctness and injection minefield.
 * Instead the Windows branch of `capture-command.ts` asks psmux to host this
 * helper, which performs the redirection with `Bun.spawn` and an argv array —
 * no shell parsing at all.
 *
 * It is a plain-JS bundle (`vendor/daemon/run-capture.js`, built by
 * scripts/build-daemon-bundle.ts) executed by the app's own bun binary, so it
 * works in a packaged app that has no `src/` tree. POSIX hosts do not use it;
 * they keep their byte-identical `sh -c` scripts for compatibility.
 *
 * Invocation:
 *   bun run-capture.js --stdout <path> [--stderr <path>] [--append]
 *       [--stdin <path>] [--exit-code <path>] [--env-file <path>]
 *       [--unset NAME]... [--strip-classic-token NAME]... -- <argv...>
 */

import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";

interface Options {
  stdout: string;
  stderr: string | null;
  append: boolean;
  stdin: string | null;
  exitCode: string | null;
  envFile: string | null;
  unset: string[];
  stripClassicTokens: string[];
  argv: string[];
}

function fail(message: string): never {
  process.stderr.write(`[run-capture] ${message}\n`);
  process.exit(2);
}

function parseArgs(args: string[]): Options {
  const opts: Options = {
    stdout: "",
    stderr: null,
    append: false,
    stdin: null,
    exitCode: null,
    envFile: null,
    unset: [],
    stripClassicTokens: [],
    argv: [],
  };
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      i++;
      break;
    }
    switch (arg) {
      case "--stdout": opts.stdout = args[++i] ?? fail("--stdout needs a value"); break;
      case "--stderr": opts.stderr = args[++i] ?? fail("--stderr needs a value"); break;
      case "--stdin": opts.stdin = args[++i] ?? fail("--stdin needs a value"); break;
      case "--exit-code": opts.exitCode = args[++i] ?? fail("--exit-code needs a value"); break;
      case "--env-file": opts.envFile = args[++i] ?? fail("--env-file needs a value"); break;
      case "--unset": opts.unset.push(args[++i] ?? fail("--unset needs a value")); break;
      case "--strip-classic-token": opts.stripClassicTokens.push(args[++i] ?? fail("--strip-classic-token needs a value")); break;
      case "--append": opts.append = true; break;
      default: fail(`unknown option ${JSON.stringify(arg)}`);
    }
  }
  opts.argv = args.slice(i);
  if (!opts.stdout) fail("--stdout is required");
  if (opts.argv.length === 0) fail("no command after --");
  return opts;
}

/** Parse the tiny `export KEY='value'` file the pipeline MCP registration
 *  writes (also tolerates `KEY=value` and double quotes). Not a general shell
 *  parser: values never contain shell expansions by construction. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = body.slice(eq + 1);
    if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1).replace(/'\\''/g, "'");
    } else if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
    }
    out[key] = value;
  }
  return out;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const env: Record<string, string | undefined> = { ...process.env };
  if (opts.envFile) {
    try {
      Object.assign(env, parseEnvFile(readFileSync(opts.envFile, "utf8")));
    } catch {
      /* absent env file is not fatal: the command still runs */
    }
    try { unlinkSync(opts.envFile); } catch { /* best-effort, matches `rm -f` */ }
  }
  for (const name of opts.unset) delete env[name];
  for (const name of opts.stripClassicTokens) {
    if (env[name]?.startsWith("ghp_")) delete env[name];
  }

  let stdinFd: number | "ignore" = "ignore";
  let stdoutFd: number | null = null;
  let stderrFd: number | null = null;
  try {
    if (opts.stdin) stdinFd = openSync(opts.stdin, "r");
    stdoutFd = openSync(opts.stdout, opts.append ? "a" : "w");
    if (opts.stderr && opts.stderr !== opts.stdout) {
      stderrFd = openSync(opts.stderr, opts.append ? "a" : "w");
    }
  } catch (e) {
    fail(`could not open stdio files: ${(e as Error).message}`);
  }

  let code = 1;
  try {
    // spawn-exempt(capture-helper): this file runs as psmux's child, not in the core; the driver already built argv/env and this only redirects stdio to files.
    const proc = Bun.spawn(opts.argv, {
      env,
      stdin: stdinFd,
      stdout: stdoutFd,
      stderr: stderrFd ?? stdoutFd,
    });
    code = await proc.exited;
  } catch (e) {
    try {
      writeFileSync(stdoutFd, `failed to start ${opts.argv[0]}: ${(e as Error).message}\n`);
    } catch { /* best-effort */ }
    code = 127;
  } finally {
    for (const fd of [stdinFd, stdoutFd, stderrFd]) {
      if (typeof fd === "number") {
        try { closeSync(fd); } catch { /* already closed */ }
      }
    }
  }

  if (opts.exitCode) {
    try { writeFileSync(opts.exitCode, String(code)); } catch { /* best-effort */ }
  }
  process.exit(code);
}

await main();
