// The Claude stub's public surface: where it lives, the environment that steers
// it, and a reader for its log. The stub itself is claude-stub.ts (documented at
// its top); every message shape is in protocol.ts.

import { chmodSync, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export * from "./protocol.ts";

const STUB = path.join(import.meta.dir, "claude-stub.ts");

/**
 * The executable the SDK spawns as `pathToClaudeCodeExecutable`
 * (`#!/usr/bin/env bun`, mode +x). It is never named `.js`/`.mjs`, so the SDK
 * runs it directly instead of handing it to node.
 */
export function claudeStubPath(): string {
  try {
    const mode = statSync(STUB).mode;
    if ((mode & 0o111) === 0) chmodSync(STUB, mode | 0o755);
  } catch {
    /* a read-only checkout keeps whatever mode the file has */
  }
  return STUB;
}

export interface ClaudeStubEnvOptions {
  /** CLAUDE_CONFIG_DIR: where the session transcript is written. */
  configDir: string;
  /** CLAUDE_STUB_LOG: every received and sent line, one JSON object each. */
  log?: string;
  /** CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1 (F33). */
  sessionStateEvents?: boolean;
  /** CLAUDE_STUB_READ_DELAY_MS: how long a user message stays read-but-not-queued (F13). */
  readDelayMs?: number;
  /** CLAUDE_STUB_STEP_MS: how long a plain tool call takes. */
  stepMs?: number;
  model?: string;
  /** CLAUDE_STUB_VERSION: `unknown` leaves the version out. */
  version?: string;
  /** CLAUDE_STUB_CAPS: the capabilities init advertises; without interrupt_receipt_v1 `cancel_queued` is ignored. */
  caps?: string[];
  /** CLAUDE_STUB_NEWFILE_DELAY_MS: how late `/clear` creates the new session file. */
  newFileDelayMs?: number;
  /** CLAUDE_STUB_STRICT_ARGV=1: an unknown flag exits 2. */
  strictArgv?: boolean;
}

/** The environment variables the stub reads, from an options object. */
export function claudeStubEnv(o: ClaudeStubEnvOptions): Record<string, string> {
  const env: Record<string, string> = { CLAUDE_CONFIG_DIR: o.configDir };
  if (o.log !== undefined) env.CLAUDE_STUB_LOG = o.log;
  if (o.sessionStateEvents) env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = "1";
  if (o.readDelayMs !== undefined) env.CLAUDE_STUB_READ_DELAY_MS = String(o.readDelayMs);
  if (o.stepMs !== undefined) env.CLAUDE_STUB_STEP_MS = String(o.stepMs);
  if (o.model !== undefined) env.CLAUDE_STUB_MODEL = o.model;
  if (o.version !== undefined) env.CLAUDE_STUB_VERSION = o.version;
  if (o.caps !== undefined) env.CLAUDE_STUB_CAPS = o.caps.join(",");
  if (o.newFileDelayMs !== undefined) env.CLAUDE_STUB_NEWFILE_DELAY_MS = String(o.newFileDelayMs);
  if (o.strictArgv) env.CLAUDE_STUB_STRICT_ARGV = "1";
  return env;
}

/** One line of CLAUDE_STUB_LOG. */
export type StubLogEntry =
  | { t: number; dir: "argv"; argv: string[]; cwd: string; pid: number; configDir: string | null }
  | { t: number; dir: "in"; line: string }
  | { t: number; dir: "out"; msg: Record<string, unknown> }
  | { t: number; dir: "exit"; code: number; reason: string; pid: number };

export function readStubLog(file: string): StubLogEntry[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as StubLogEntry);
}

/** The stub's stdout lines, parsed, in order. */
export function stubOut(log: StubLogEntry[]): Array<Record<string, unknown>> {
  return log.flatMap((e) => (e.dir === "out" ? [e.msg] : []));
}

/** The lines the stub received, parsed. */
export function stubIn(log: StubLogEntry[]): Array<Record<string, unknown>> {
  return log.flatMap((e) => (e.dir === "in" ? [JSON.parse(e.line) as Record<string, unknown>] : []));
}

/** The transcript lines of a session file, parsed. */
export function readTranscript(file: string): Array<Record<string, unknown>> {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}
