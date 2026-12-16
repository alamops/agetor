/**
 * Shared helpers of the one-shot CLI stubs (codex, gemini, copilot, opencode 1.x).
 *
 * Every stub is a real executable script (`#!/usr/bin/env bun`), so a test or an e2e run
 * exercises real pipes, exit codes and signals. Nothing here reaches a network, runs a real
 * CLI or reads or writes outside the directories named by the environment it is given.
 *
 * Scenario markers: put one in the prompt text (the LAST marker in the prompt wins):
 *   (none)               a short successful turn
 *   __stub_long__        a successful turn with more than 100 KB of output over many lines
 *   __stub_permission__  a tool call that needs permission: approved when the CLI was started
 *                        with its own auto-approve flag, otherwise denied the way that CLI
 *                        reports a denial in one-shot mode (no CLI here can ask in one-shot mode)
 *   __stub_error__       the CLI's recorded error shape for a failed turn (exit code 1)
 *   __stub_crash_<n>__   some output, a line on stderr, then exit with code <n> and no
 *                        terminal event
 *   __stub_silent__      exit 0 with no output at all
 *   __stub_hang__        print the start line, then run until a signal ends the process
 *   __stub_linger__      a successful turn including its terminal event, then run until a signal
 *                        ends the process (a CLI whose child process keeps its pipes open)
 *
 * Environment:
 *   ONESHOT_STUB_LOG          a file that gets one JSON line per invocation:
 *                             {kind, argv, cwd, stdin, env}
 *   ONESHOT_STUB_STATE_DIR    where a stub remembers the sessions it issued (default
 *                             `<HOME>/.oneshot-stubs`, else the temp folder)
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export type OneshotKind = "codex" | "gemini" | "copilot" | "opencode1";

export const STUB_MARKER_LONG = "__stub_long__";
export const STUB_MARKER_PERMISSION = "__stub_permission__";
export const STUB_MARKER_ERROR = "__stub_error__";
export const STUB_MARKER_SILENT = "__stub_silent__";
export const STUB_MARKER_HANG = "__stub_hang__";
export const STUB_MARKER_LINGER = "__stub_linger__";
/** `__stub_crash_<exit code>__`. */
export const STUB_MARKER_CRASH_PREFIX = "__stub_crash_";

export type Scenario =
  | { kind: "success" | "long" | "permission" | "error" | "silent" | "hang" | "linger" }
  | { kind: "crash"; code: number };

const MARKERS: Array<{ re: RegExp; make: (m: RegExpExecArray) => Scenario }> = [
  { re: /__stub_long__/g, make: () => ({ kind: "long" }) },
  { re: /__stub_permission__/g, make: () => ({ kind: "permission" }) },
  { re: /__stub_error__/g, make: () => ({ kind: "error" }) },
  { re: /__stub_silent__/g, make: () => ({ kind: "silent" }) },
  { re: /__stub_hang__/g, make: () => ({ kind: "hang" }) },
  { re: /__stub_linger__/g, make: () => ({ kind: "linger" }) },
  { re: /__stub_crash_(\d{1,3})__/g, make: (m) => ({ kind: "crash", code: Number(m[1]) }) },
];

/** The scenario a prompt selects: the marker that appears last wins; none means success. */
export function parseScenario(prompt: string): Scenario {
  let best: Scenario = { kind: "success" };
  let bestAt = -1;
  for (const { re, make } of MARKERS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(prompt)) !== null) {
      if (m.index > bestAt) {
        bestAt = m.index;
        best = make(m);
      }
    }
  }
  return best;
}

export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Env names recorded in the invocation log. Token values are never recorded, only whether they are set. */
const LOGGED_ENV = [
  "HOME", "CODEX_HOME", "COPILOT_HOME", "CLAUDE_CONFIG_DIR", "AGETOR_DATA_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "XDG_STATE_HOME", "XDG_CACHE_HOME", "COPILOT_ALLOW_ALL", "OPENCODE_DISABLE_AUTOUPDATE", "GEMINI_CLI_HOME",
];
const LOGGED_SECRET_ENV = ["GH_TOKEN", "GITHUB_TOKEN", "OPENAI_API_KEY"];

export function logInvocation(kind: OneshotKind, stdin: string | null): void {
  const file = process.env.ONESHOT_STUB_LOG;
  if (!file) return;
  const env: Record<string, string | boolean> = {};
  for (const name of LOGGED_ENV) if (process.env[name] !== undefined) env[name] = process.env[name]!;
  for (const name of LOGGED_SECRET_ENV) if (process.env[name] !== undefined) env[name] = true;
  try {
    appendFileSync(file, `${JSON.stringify({ kind, argv: process.argv.slice(2), cwd: process.cwd(), stdin, env })}\n`);
  } catch {
    /* the log is best effort */
  }
}

/** Write to stdout and wait until it is written, so a following exit cannot cut it off. */
export async function out(text: string): Promise<void> {
  await Bun.write(Bun.stdout, text);
}

export async function outLine(line: string): Promise<void> {
  await out(`${line}\n`);
}

export async function errLine(line: string): Promise<void> {
  await Bun.write(Bun.stderr, `${line}\n`);
}

/** The value after `flag` in argv, or null. */
export function flagValue(argv: string[], flag: string): string | null {
  const i = argv.indexOf(flag);
  if (i < 0) return null;
  return argv[i + 1] ?? null;
}

/** About 400 characters of filler for line `n`, so `count` lines pass 100 KB. */
export function longText(n: number): string {
  return `line ${n}: ${"abcdefghij".repeat(40)}`;
}
export const LONG_LINE_COUNT = 300;

/** Keep the process alive until a signal ends it (the default action of SIGTERM and SIGINT). */
export function hangForever(): void {
  setInterval(() => {}, 60_000);
}

function stateDir(): string {
  const dir = process.env.ONESHOT_STUB_STATE_DIR
    ?? path.join(process.env.HOME && process.env.HOME !== "" ? process.env.HOME : tmpdir(), ".oneshot-stubs");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Remember a session id this stub issued, so a later resume can tell a known id from an unknown one. */
export function rememberSession(kind: OneshotKind, id: string): void {
  appendFileSync(path.join(stateDir(), `${kind}.sessions`), `${id}\n`);
}

export function knowsSession(kind: OneshotKind, id: string): boolean {
  const file = path.join(stateDir(), `${kind}.sessions`);
  if (!existsSync(file)) return false;
  return readFileSync(file, "utf8").split("\n").includes(id);
}
