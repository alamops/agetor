// The Claude stub's public surface: where it lives, the environment that steers
// it, and a reader for its log. The stub itself is claude-stub.ts (documented at
// its top); every message shape is in protocol.ts. Servers, plugins, skills, rules, hooks and sign-in are in
// ext-state.ts (seed file, knobs and records at its top) and ext-cli.ts.

import { chmodSync, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { EXT_COMMANDS_FILE, EXT_EVENTS_FILE, EXT_SEED_FILE, EXT_STARTS_FILE, type Obj, type StubExtSeed, writeJson } from "./ext-state.ts";

export * from "./protocol.ts";
export type { StubExtSeed } from "./ext-state.ts";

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
  /** CLAUDE_STUB_EXT_*: see ext-state.ts. */
  ext?: { connectMs?: number; connectTimeoutMs?: number; rulesLagMs?: number; authDoneMs?: number; unsupported?: string[] | "all"; probeFail?: boolean; cliFail?: Record<string, string>; cliDelayMs?: number; elicitFile?: string };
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
  const x = o.ext ?? {};
  if (x.connectMs !== undefined) env.CLAUDE_STUB_EXT_CONNECT_MS = String(x.connectMs);
  if (x.connectTimeoutMs !== undefined) env.CLAUDE_STUB_EXT_CONNECT_TIMEOUT_MS = String(x.connectTimeoutMs);
  if (x.rulesLagMs !== undefined) env.CLAUDE_STUB_EXT_RULES_LAG_MS = String(x.rulesLagMs);
  if (x.authDoneMs !== undefined) env.CLAUDE_STUB_EXT_AUTH_DONE_MS = String(x.authDoneMs);
  if (x.unsupported !== undefined) env.CLAUDE_STUB_EXT_UNSUPPORTED = String(x.unsupported);
  if (x.probeFail) env.CLAUDE_STUB_EXT_PROBE_FAIL = "1";
  if (x.cliFail !== undefined) env.CLAUDE_STUB_EXT_CLI_FAIL = JSON.stringify(x.cliFail);
  if (x.cliDelayMs !== undefined) env.CLAUDE_STUB_EXT_CLI_DELAY_MS = String(x.cliDelayMs);
  if (x.elicitFile !== undefined) env.CLAUDE_STUB_EXT_ELICIT_FILE = x.elicitFile;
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
  // What follows the last line break is a line the stub is still writing.
  return readFileSync(file, "utf8")
    .split("\n")
    .slice(0, -1)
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

function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as T);
}

/** The transcript lines of a session file, parsed. */
export function readTranscript(file: string): Array<Record<string, unknown>> {
  return readJsonl(file);
}

// ---------------------------------------------------------------------------
// Servers, plugins, sign-in (ext-state.ts)
// ---------------------------------------------------------------------------

/** Writes `.stub-ext.json` of an account whole; what the stub wrote there before is gone. */
export function seedStubExt(configDir: string, seed: StubExtSeed): void {
  writeJson(path.join(configDir, EXT_SEED_FILE), seed);
}

/** The fixture marketplace `fixture-market`: `notes`, `tickets`, `reports` and `built`. */
export const STUB_MARKETPLACE = path.join(import.meta.dir, "marketplace");
/** The address of the server of its plugin `tickets`; a seeded connector with the same one hides that server (F1). */
export const STUB_SHARED_MCP_URL = "https://tickets.example.invalid/mcp";

export interface StubServerStart {
  at: number;
  pid: number;
  sessionId: string | null;
  cwd: string;
  name: string;
  scope: string;
  source: string;
  definition: Obj;
  serverPid?: number;
}

export interface StubCommand {
  at: number;
  pid: number;
  cwd: string;
  argv: string[];
  envNames: string[];
  stdin: boolean;
}

export interface StubExtEvent extends Obj {
  at: number;
  pid: number;
  event: "session" | "session-file" | "prompt" | "hook" | "elicitation-answer";
}

/** Every server any stub process of this account started, in order. */
export const readStubStarts = (configDir: string): StubServerStart[] => readJsonl(path.join(configDir, EXT_STARTS_FILE));
/** Every `claude mcp|plugin|auth …` of this account, in order. */
export const readStubCommands = (configDir: string): StubCommand[] => readJsonl(path.join(configDir, EXT_COMMANDS_FILE));
export const readStubExtEvents = (configDir: string): StubExtEvent[] => readJsonl(path.join(configDir, EXT_EVENTS_FILE));
