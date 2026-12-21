/**
 * `agetor claude <area> <verb> (--task <id> | --harness <id>)`: the CLI twin of the Claude extensions manager
 * (docs/plans/claude-mcp-plugins-parity.md §3.14). Every verb calls the `/claude-ext` route the app calls.
 *
 * - **Secrets.** A definition, a pasted line, option values and a sign-in code come on stdin. An argument is readable by every
 *   program on the computer, so one that would hold a secret is refused, and never repeated in the refusal.
 * - **Consent.** What can make a program run (an add, an install, an approval, a hook) is shown and asked about first. `--yes`
 *   skips the question; with no terminal and no `--yes` nothing is sent at all.
 * - **Untrusted text.** Names, descriptions, commands and messages come from repositories, plugins and marketplaces. All of it is
 *   printed escaped, and a name inside a suggested command is quoted for the shell as well.
 * - **Jobs.** A request that runs long answers with a job id; the command follows it to its result.
 * - **Stacks.** A change whose copy to a stack's other accounts would replace what only they have (`ext-stack-replaces`) shows
 *   that list and is sent again, the same request, with its `accept` once the user said yes (`--yes` says it).
 */
import * as p from "@clack/prompts";
import { createHash } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getClient, getClientIfRunning, type Flags } from "../context.ts";
import { c, errln, isTTY, out, printJson, table } from "../output.ts";
import { ApiError, type AgetorClient, type ExtRequestScope } from "../api-client.ts";
import { flagValue } from "../args.ts";
import { resolveTask } from "../resolve.ts";
import { usageError } from "../usage.ts";
import { printableLines, readStreamText } from "./bundle.ts";
import { escapeControlChars, escapeFreeText, truncateText } from "../../shared/terminal-text.ts";
import {
  ACCEPT_REPLACE_PARAM,
  EXT_MASK,
  isExtPending,
  keptHookSecretsForNewAddress,
  keptSecretsForNewAddress,
  sameEndpoint,
  gitAddressCredentials,
  launchedProgram,
  mcpDefinitionNote,
  redactHookConfig,
  redactMcpConfig,
  redactUrl,
  whatMoved,
} from "../../shared/claude-ext.ts";
import { webLinkAddress } from "../../shared/tmux-choice-class.ts";
import type {
  AccountResponse,
  ApprovedConnects,
  CacheImpact,
  CensusRecord,
  ExtChangeResult,
  ExtConfigScope,
  ExtContext,
  ExtErrorExtras,
  ExtFileProblem,
  ExtJob,
  ExtOk,
  ExtPending,
  ExtProjectAccess,
  ExtReply,
  ExtScope,
  ExtSettingsResult,
  HookEntry,
  HookRow,
  McpConnectionStatus,
  McpServerDefinition,
  Overview,
  PluginOption,
  ProjectServerDecisionResponse,
  RestartReason,
  RuleBehavior,
  ServerAddResponse,
  ServerRow,
  ServerStatusResponse,
  SettingsTargetKind,
  SignInStartResponse,
  SkillState,
  StackReplacement,
  StrictReason,
} from "../../shared/claude-ext.ts";
import { parseClaudeMcpAddLine, parseMcpJsonPaste } from "../../shared/claude-ext-parse.ts";

/* ── Words ──────────────────────────────────────────────────────────────── */

const SCOPE_LABELS: Record<ExtConfigScope, string> = {
  user: "All my projects",
  local: "Only me, this repository",
  project: "Shared with the project",
};
const CONFIG_SCOPES = ["user", "local", "project"] as const;
const SKILL_SCOPES = ["user", "project"] as const;
const SETTINGS_TARGETS = ["user", "local", "project", "local-worktree"] as const;
const SKILL_STATES: readonly SkillState[] = ["on", "off", "user-invocable-only", "name-only"];
const BEHAVIORS: readonly RuleBehavior[] = ["allow", "ask", "deny"];

const PLUGIN_WARNING = "A plugin can add MCP servers, hooks and skills, which run on this computer with your permissions.";
const CONVERSATION_COST =
  "This changes the tools of a conversation that has already started, so its next message reads the whole conversation again at full price.";

const PROJECT_ACCESS: Record<ExtProjectAccess, string | null> = {
  listed: null,
  account: "Use --task to see what a task's repository adds.",
  "not-started": "Start the task once to see what its repository adds.",
  untrusted: "Trust this folder first, by starting the task, to see what it adds.",
  "multi-repository": `This task has several repositories, so only "${SCOPE_LABELS.user}" can be changed from here.`,
};

const STRICT: Record<StrictReason, string> = {
  unreadable: "A .mcp.json on the way to this folder could not be read",
  "claude-too-old": "This Claude Code is too old to hold back servers that are not approved",
  error: "Agetor could not work out which servers may start",
};

const RESTART: Record<RestartReason, string> = {
  "stale-server": "A server that is no longer approved still runs. Restart the session to stop it",
  "load-approved": "An approved server loads after the session is restarted",
  "duplicate-found": "A claude.ai connector hides a plugin's server. Restart the session to use the plugin's",
  "signed-in": "You signed in after this session started. Restart the session to use the new sign-in",
};

const CONNECTS: Record<ApprovedConnects, string> = {
  now: "it is starting in this session",
  "turn-end": "it connects when this turn ends",
  apply: "it waits for 'agetor claude apply'",
  restart: "it loads from the next session, or after 'agetor claude restart'",
  "not-in-session": "it does not load in this account's sessions, which its own Claude arguments start with --strict-mcp-config",
};

/* ── Timing ─────────────────────────────────────────────────────────────── */

const JOB_POLL_MS = 1_000;
const SIGN_IN_POLL_MS = 2_000;
/** A connector's sign-in ends on claude.ai and tells nobody, so each look is a reconnect. */
const CONNECTOR_POLL_MS = 10_000;
/** Looks in a row that may fail because the core is busy, restarting or gone for a moment. */
const POLL_MISSES = 15;
/** Commands a plugin may ask to run, one after another, before `--yes` stops saying yes. */
const MAX_CONFIRMED_COMMANDS = 3;
/** Lists of what a stack's copy would replace, one after another, before `--yes` stops saying yes: one that never stops growing. */
const MAX_REPLACE_ROUNDS = 3;

/* ── Seams and state of one command ─────────────────────────────────────── */

/** `true` for yes, `false` for No or Esc, `null` for Ctrl+C. */
type Answer = boolean | null;

export interface ClaudeExtDeps {
  /** Replaces the terminal check and the prompt. */
  confirm?: (question: string) => Promise<Answer>;
  /** Overrides the terminal check when no `confirm` is given. `controlling`: one can be opened although stdin is a pipe. */
  tty?: { stdout: boolean; stdin: boolean; controlling: boolean };
  readStdin?: () => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /**
   * A client with the core's credentials read again, for a wait whose core answered 401: it restarted with a new token. Null when
   * no core runs now. Default: the core's file, unless the caller gave the client.
   */
  renew?: () => Promise<AgetorClient | null>;
}

interface Args {
  pos: string[];
  has(flag: string): boolean;
  get(flag: string): string | undefined;
  /** Every value of a flag that may be given several times, in order. */
  all(flag: string): string[];
}

interface Run {
  /** The `USAGE` key, for a misused command. */
  key: string;
  args: Args;
  json: boolean;
  deps: ClaudeExtDeps;
  stdinUsed: boolean;
  /** A change was sent: an answer that gets lost does not mean nothing happened. */
  sent: boolean;
  /** The server being added after others of the same command already were: a refusal is about this one alone (`ofThisOne`). */
  adding?: string;
  /** A JSON document was printed: `--json` prints one per command, so what goes wrong after it goes to stderr as text. */
  printed: boolean;
  /** The `accept` of the last list of `ext-stack-replaces` the user said yes to, sent with every change after it. */
  acceptReplace?: string;
  /** Reads the core's credentials again; null when the command cannot know where its core is. */
  renew: (() => Promise<AgetorClient | null>) | null;
  connect(): Promise<Target>;
}

/** Who the command is about, once the core was asked. */
interface Target {
  /** Replaced when a wait reads the core's credentials again. */
  ext: AgetorClient["claudeExt"];
  scope: ExtScope;
  /** The scope as typed in a suggested command. */
  where: string;
  harnessId: string;
  /** An account's label, for a sentence about it; its id when it cannot be read. */
  label(harnessId: string): Promise<string>;
}

const sleepOf = (run: Run) => run.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
const nowOf = (run: Run) => run.deps.now ?? Date.now;

/* ── Text ───────────────────────────────────────────────────────────────── */

const id = (text: string): string => escapeControlChars(text);
const say = (text: string): string => escapeFreeText(text);
const ok = (text: string): void => out(`${c.green("✓")} ${text}`);
const warn = (text: string): void => out(`${c.yellow("!")} ${text}`);
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** A word of a suggested command: escaped, and quoted so that a hostile name stays one argument when it is copied. zsh runs on `=name` too. */
function word(text: string): string {
  const shown = escapeControlChars(text);
  return shown === "-" || /^[\w@%+:,./][\w@%+=:,./-]*$/.test(shown) ? shown : `'${shown.replaceAll("'", `'\\''`)}'`;
}

/** A flag with its value, written so that a value that looks like a flag is read as a value. */
const option = (flag: string, value: string): string => `${flag}${value.startsWith("-") ? "=" : " "}${word(value)}`;

/** A command to copy. What looks like a flag among `names` comes last, after `--`. */
function suggest(t: Target, verb: string, names: string[], options = ""): string {
  const words = names.map((n) => ` ${word(n)}`).join("");
  const rest = `${options === "" ? "" : ` ${options}`} ${t.where}`;
  return `agetor claude ${verb}${names.some((n) => n.startsWith("-") && n !== "-") ? `${rest} --${words}` : `${words}${rest}`}`;
}

/** Text shown whole and indented. `strict` writes out every character that hides or reorders text: a command to be confirmed. */
function block(text: string, strict = false): string[] {
  const lines = strict ? text.split(/\r\n|\r|\n/).map((line) => escapeControlChars(line)) : printableLines(text.replace(/\s+$/, ""));
  return lines.map((line) => `  ${c.dim("│")} ${line}`);
}

const jsonBlock = (value: unknown): string[] => block(JSON.stringify(value, null, 2) ?? "null", true);

const when = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/**
 * An address a server or Claude gave, for a person to open: as the browser reads it, with its host, or not at all when it has a
 * user name or a password, which only serve to make one host look like another (`webLinkAddress`). `--json` keeps it as given.
 */
function linkLines(raw: string, indent = "  "): { ok: boolean; lines: string[] } {
  const address = webLinkAddress(raw);
  if ("refused" in address) return { ok: false, lines: [`${indent}${c.yellow("!")} The address is not shown. ${say(address.refused)}`] };
  return { ok: true, lines: [`${indent}${id(address.url)}`, c.dim(`${indent}it goes to ${id(address.host)}`)] };
}

/**
 * The host an address typed for a confirmation goes to (`webLinkAddress`). One with a user name in it is said to go to its host,
 * not to what comes before the `@`.
 */
function hostLine(raw: string): string[] {
  const address = webLinkAddress(raw);
  if (!("refused" in address)) return [c.dim(`  it goes to ${id(address.host)}`)];
  const u = URL.canParse(raw) ? new URL(raw) : null;
  const user = u !== null && u.host !== "" && (u.username !== "" || u.password !== "");
  return [`  ${c.yellow("!")} ${user ? `It goes to ${id(u.host)}. What comes before the @ is a user name, not where it goes.` : say(address.refused)}`];
}

/**
 * A source a marketplace or a plugin names. A web address with a user name or a password in it is shown with a mask in their
 * place and with the host it goes to, because a user name can look like one.
 */
function sourceText(raw: string): string {
  if (!/^https?:\/\//i.test(raw)) return id(raw);
  const address = webLinkAddress(raw);
  if (!("refused" in address)) return id(address.url);
  const host = URL.canParse(raw) ? new URL(raw).host : "";
  return `${id(redactUrl(raw))}${host === "" ? "" : ` (it goes to ${id(host)})`}`;
}

/** The one JSON document of a `--json` command. */
function emit(run: Run, value: unknown): void {
  run.printed = true;
  printJson(value);
}

/* ── Arguments ──────────────────────────────────────────────────────────── */

/**
 * The arguments after a verb. What is not known is refused and not repeated: it can be a secret typed in the wrong place.
 * A value may be attached (`--for=<name>`), the only way to give one that starts with `-`; after `--`, nothing is a flag.
 * `--yes` is known everywhere, since a verb that asks nothing has nothing to skip; every other flag only where it counts.
 * A flag of `lists` may be given several times.
 */
function parseArgs(key: string, args: string[], known: { flags?: string[]; values?: string[]; lists?: string[]; min?: number; max?: number } = {}): Args {
  const pos: string[] = [];
  const set = new Set<string>();
  const values = new Map<string, string>();
  const lists = new Map<string, string[]>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      pos.push(...args.slice(i + 1));
      break;
    }
    if (a === "-y" || a === "--yes" || known.flags?.includes(a)) {
      set.add(a === "-y" ? "--yes" : a);
      continue;
    }
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const name = eq < 0 ? a : a.slice(0, eq);
    const list = known.lists?.includes(name) === true;
    if (name === "--task" || name === "--harness" || known.values?.includes(name) || list) {
      if (values.has(name)) throw new Error(`'${name}' is given twice`);
      const value = eq < 0 ? flagValue(args, ++i, name, true) : a.slice(eq + 1);
      if (value === "") throw new Error(`'${name}' needs a value`);
      if (list) lists.set(name, [...(lists.get(name) ?? []), value]);
      else values.set(name, value);
    } else if (a.startsWith("-") && a !== "-") throw usageError(key);
    else pos.push(a);
  }
  if (pos.length < (known.min ?? 0) || pos.length > (known.max ?? known.min ?? 0)) throw usageError(key);
  if (values.has("--task") === values.has("--harness")) {
    throw new Error(`say which Claude account: --task <task-id> or --harness <id>, one of them (${usageError(key).message})`);
  }
  return { pos, has: (flag) => set.has(flag), get: (flag) => values.get(flag), all: (flag) => lists.get(flag) ?? [] };
}

function oneOf<T extends string>(flag: string, value: string | undefined, allowed: readonly T[]): T | undefined {
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) throw new Error(`'${flag}' must be one of ${allowed.join(", ")} (got '${id(value)}')`);
  return value as T;
}

const scopeFlag = (args: Args): ExtConfigScope | undefined => oneOf("--scope", args.get("--scope"), CONFIG_SCOPES);

/** `-`, written out so that a command never waits on stdin by surprise. */
function needsDash(run: Run, at: number): void {
  if (run.args.pos[at] !== "-") throw usageError(run.key);
}

function taskOnly(run: Run, why: string): void {
  if (run.args.get("--task") === undefined) throw new Error(`this needs --task: ${why}`);
}

/** A folder on the command line is meant from the shell's folder, which the core does not know. */
function fullPath(folder: string): string {
  if (folder === "~" || folder.startsWith("~/")) return path.join(os.homedir(), folder.slice(1));
  return path.resolve(folder);
}

/* ── Input and consent ──────────────────────────────────────────────────── */

async function readInput(run: Run, what: string): Promise<string> {
  run.stdinUsed = true;
  if (!run.deps.readStdin && process.stdin.isTTY) errln(c.dim(`Paste ${what}, then press Enter and Ctrl+D.`));
  const text = await (run.deps.readStdin ?? (() => readStreamText(() => Bun.stdin.stream(), "stdin")))();
  if (text.trim() === "") throw new Error(`stdin was empty: it must hold ${what}`);
  return text;
}

/** With `--client-secret`, the last line that is not empty is the OAuth client secret. */
async function readWithSecret(run: Run, what: string): Promise<{ text: string; clientSecret?: string }> {
  if (!run.args.has("--client-secret")) return { text: await readInput(run, what) };
  const lines = (await readInput(run, `${what}, and the client secret on a line of its own below it`)).trimEnd().split(/\r\n|\r|\n/);
  const clientSecret = lines.pop()!.trim();
  const text = lines.join("\n");
  if (text.trim() === "") throw new Error(`with --client-secret, stdin must hold ${what} and then the client secret on a line of its own`);
  return { text, clientSecret };
}

function parseJsonObject(text: string, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // The engine's message can quote the text, secrets included.
    throw new Error(`stdin is not valid JSON: it must hold ${what}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`stdin must hold ${what}`);
  return value as Record<string, unknown>;
}

/** The terminal the command was started from, also when stdin is a pipe. Null when there is none. */
function openTerminal(): number | null {
  if (process.platform === "win32") return null;
  try {
    return openSync("/dev/tty", "r");
  } catch {
    return null;
  }
}

function canAsk(run: Run): boolean {
  if (run.json) return false;
  if (run.deps.confirm) return true;
  if (run.deps.tty) return run.deps.tty.stdout && (run.stdinUsed ? run.deps.tty.controlling : run.deps.tty.stdin);
  if (!isTTY) return false;
  if (!run.stdinUsed) return Boolean(process.stdin.isTTY);
  const fd = openTerminal();
  if (fd !== null) closeSync(fd);
  return fd !== null;
}

/** Refuses before anything is read or sent when the question to come could not be asked. */
function requireConsent(run: Run): void {
  if (run.args.has("--yes") || canAsk(run)) return;
  throw new Error(`'agetor ${run.key}' asks before it changes anything, and there is no terminal to ask in. Pass --yes to go ahead without being asked`);
}

async function ask(run: Run, question: string): Promise<Answer> {
  if (run.deps.confirm) return run.deps.confirm(question);
  if (run.stdinUsed) {
    // stdin held the definition and is at its end, so the answer is one line typed in the terminal itself.
    const fd = openTerminal();
    if (fd === null) return false;
    try {
      process.stdout.write(`${question} [y/N] `);
      const buffer = Buffer.alloc(256);
      return /^y(?:es)?$/i.test(buffer.toString("utf8", 0, readSync(fd, buffer)).trim());
    } finally {
      closeSync(fd);
    }
  }
  // Esc and Ctrl+C are one cancel to clack; only the raw byte tells an interrupt from a No (as in `askCompact`).
  let interrupted = false;
  const onData = (chunk: Buffer | string) => {
    if (String(chunk).includes("\u0003")) interrupted = true;
  };
  process.stdin.on("data", onData);
  try {
    const answer = await p.confirm({ message: question, initialValue: false });
    return p.isCancel(answer) ? (interrupted ? null : false) : answer === true;
  } finally {
    process.stdin.off("data", onData);
  }
}

/** Shows `facts` and asks. Calls nothing of the two with `--yes`. */
async function consent(run: Run, facts: () => Promise<string[]> | string[], question: string): Promise<boolean> {
  if (run.args.has("--yes")) return true;
  for (const line of await facts()) out(line);
  return answered(await ask(run, question));
}

/** `cancelled`: what a no leaves, when it is not nothing. */
function answered(answer: Answer, cancelled = "cancelled, nothing was changed"): boolean {
  if (answer === true) return true;
  if (answer === null) process.exitCode = 130;
  out(c.dim(cancelled));
  return false;
}

/**
 * Where a change goes, for the stack line of its confirmation. `kind`: a stack that does not copy settings keeps rules, folders
 * and hooks on its first account; servers, plugins and skills are copied in both modes. `to`: a scope, a repository's own
 * settings file (`local-worktree`), or a backup account's own entry (`own`).
 */
interface Placement {
  kind: "settings" | "server" | "plugin" | "skill";
  to: ExtConfigScope | SettingsTargetKind;
}

/** What the core does with a change on a stack, as `ScopePicker.settingsScopeNotes` says it in the app. Null outside a stack. */
async function stackLine(t: Target, context: ExtContext, place: Placement): Promise<string | null> {
  const { stack } = context;
  if (!stack || stack.members.length < 2) return null;
  const name = async (harnessId: string) => id(harnessId === context.harnessId ? context.harnessLabel : await t.label(harnessId));
  if (place.to === "own") return `the change is made on ${await name(context.harnessId)} only: it is this account's own entry, which no copy reaches`;
  // A repository's file or folder is no account's. A server of "Only me" is kept in the account's own file, and a plugin is
  // installed in the account whatever its scope.
  if (place.kind !== "plugin" && (place.to === "project" || (place.kind === "settings" && place.to !== "user"))) {
    return "it is kept in the repository, which every account of the stack reads";
  }
  const first = await name(stack.writeAccount);
  if (place.kind === "settings" && !stack.mirrorsSettings) {
    const left = stack.writeAccount === context.harnessId ? "" : `; ${id(context.harnessLabel)} does not get it`;
    return `the change is made on ${first} only, because this stack does not copy rules, folders and hooks${left}`;
  }
  return `the change is made on ${first} and copied to the others`;
}

/** What every confirmation says beside the change itself: the account, what a stack does with it, where it is kept, and what it costs. */
async function placeFacts(t: Target, context: ExtContext | null, to: ExtConfigScope | null, place: Placement | null = null): Promise<string[]> {
  const lines: string[] = [];
  if (context) {
    lines.push(`  account  ${id(context.harnessLabel)}${context.email ? ` (${id(context.email)})` : ""}`);
    const stack = place === null ? null : await stackLine(t, context, place);
    if (stack !== null) lines.push(`  stack    ${stack}`);
  }
  if (to !== null) lines.push(`  kept in  ${SCOPE_LABELS[to]}`);
  if (context?.hasConversation) lines.push(`  ${c.yellow("!")} ${CONVERSATION_COST}`);
  return lines;
}

/** The context for a confirmation. Null when it cannot be read: the change itself then says what is wrong. */
const contextFor = (t: Target): Promise<ExtContext | null> => t.ext.servers(t.scope).then((r) => r.context, () => null);

function checkOffered(context: ExtContext | null, to: ExtConfigScope): void {
  if (!context || context.scopes.includes(to)) return;
  throw new Error(`"${SCOPE_LABELS[to]}" cannot be used here. ${PROJECT_ACCESS[context.project] ?? ""}`.trim());
}

/* ── Sending, jobs and results ──────────────────────────────────────────── */

/**
 * A look of a wait that failed for a moment, so that the next one may work: no answer, a core that restarts or is busy, a session
 * whose connection is down, a read that was slow (504). A 401 is a core that restarted with a new token: the next look uses the
 * one its file has now.
 */
async function isPassing(run: Run, t: Target, err: unknown): Promise<boolean> {
  if (!(err instanceof ApiError)) return false;
  if (err.status === 401) {
    if (run.renew === null) return false;
    const fresh = await run.renew().catch(() => null);
    if (fresh) t.ext = fresh.claudeExt;
    return true;
  }
  return err.status === 0 || err.status === 503 || err.status === 504;
}

async function settle<T>(run: Run, t: Target, reply: ExtReply<T>, quiet = run.json): Promise<T> {
  if (!isExtPending(reply)) return reply as Exclude<typeof reply, ExtPending>;
  if (!quiet) errln(c.dim("still working… (Ctrl+C stops waiting; the work goes on)"));
  for (let misses = 0; ;) {
    await sleepOf(run)(JOB_POLL_MS);
    let job: ExtJob;
    try {
      job = await t.ext.job(t.scope, reply.jobId);
      misses = 0;
    } catch (err) {
      if ((await isPassing(run, t, err)) && ++misses < POLL_MISSES) continue;
      if (err instanceof ApiError && err.status === 404) {
        throw new Error("Agetor no longer knows how this ended, perhaps because it was restarted. The change may have been made: look before you try again");
      }
      throw err;
    }
    if (job.state === "done") return job.result as T;
    if (job.state === "failed") throw new ApiError(job.status, job.error, job.error.error);
  }
}

/** The user said no to a question a change asked on its way. Nothing was changed, and `answered` has said so. */
class Declined extends Error {}

const replacesOf = (err: unknown): ExtErrorExtras["ext-stack-replaces"] | null => {
  if (!(err instanceof ApiError) || err.code !== "ext-stack-replaces") return null;
  const { replaces, accept } = err.body as { replaces?: unknown; accept?: unknown };
  return Array.isArray(replaces) && typeof accept === "string" ? { replaces: replaces as StackReplacement[], accept } : null;
};

/** A refusal as this command may repeat it: the core's "Nothing was changed" is about one request, and servers before it were added. */
const ofThisOne = (run: Run, message: string): string =>
  run.adding === undefined ? message : message.replace(/\bnothing was changed\b/gi, () => `${run.adding} was not added`);

/** What the copy to a stack's other accounts would replace, account by account. */
function replaceLines(run: Run, err: ApiError, list: StackReplacement[]): string[] {
  const byAccount = new Map<string, { label: string; items: StackReplacement[] }>();
  for (const r of list) {
    const at = byAccount.get(r.harnessId) ?? { label: r.label, items: [] };
    at.items.push(r);
    byAccount.set(r.harnessId, at);
  }
  return [
    `${c.yellow("!")} ${say(ofThisOne(run, err.message))}`,
    ...[...byAccount.values()].flatMap(({ label, items }) => [
      `  only ${c.bold(id(label))} has:`,
      ...items.map((r) => `    ${r.kind.padEnd(7)}  ${say(r.text)}`),
    ]),
    "  The change replaces these there.",
  ];
}

/**
 * Sends a change and follows it to its result. When its copy to the stack's other accounts would replace what only they have
 * (`ext-stack-replaces`, in the answer or from its job), that list is shown and, once the user says yes, the same request is sent
 * again with the list's `accept`; a list that changed meanwhile is asked about again. Throws `Declined` for a no, after saying
 * `cancelled` (by default, that nothing was changed).
 */
async function change<T>(run: Run, t: Target, send: (scope: ExtRequestScope) => Promise<ExtReply<T>>, cancelled?: string): Promise<T> {
  run.sent = true;
  for (let rounds = 1; ; rounds++) {
    const scope: ExtRequestScope = run.acceptReplace === undefined ? t.scope : { ...t.scope, [ACCEPT_REPLACE_PARAM]: run.acceptReplace };
    try {
      return await settle(run, t, await send(scope));
    } catch (err) {
      const asked = replacesOf(err);
      if (!asked || (run.args.has("--yes") ? rounds > MAX_REPLACE_ROUNDS : !canAsk(run))) throw err;
      // What --yes accepts is said too, on stderr under --json, which keeps stdout for its one document.
      for (const line of replaceLines(run, err as ApiError, asked.replaces)) (run.json ? errln : out)(line);
      if (!run.args.has("--yes") && !answered(await ask(run, "Make the change, and replace these?"), cancelled)) throw new Declined();
      run.acceptReplace = asked.accept;
    }
  }
}

/** The stack fields of an answer: a settings edit, a server, plugin or skill change, and an undo can carry them. */
type CopyOutcome = Pick<ExtChangeResult, "note" | "mirrored" | "kept">;

/** Said when the stack's other accounts did not all get a change and nothing else in the answer says so. */
const NOT_EVERY_ACCOUNT = "Not every account of the stack has it now.";

/**
 * What the core wrote about a change (its `note`), what the copy to the stack's other accounts left them of their own (`kept`),
 * and, when neither says it, `notCopied` for an answer that is not `mirrored`: each thing once.
 */
function copyLines(result: CopyOutcome, notCopied: string | null = result.mirrored === false ? NOT_EVERY_ACCOUNT : null): string[] {
  const lines: string[] = [];
  if (result.note) lines.push(...printableLines(result.note).map((l) => `${c.yellow("!")} ${l}`));
  const kept = Array.isArray(result.kept) ? result.kept : [];
  const byAccount = new Map<string, { label: string; items: StackReplacement[] }>();
  for (const k of kept) byAccount.set(k.harnessId, { label: k.label, items: [...(byAccount.get(k.harnessId)?.items ?? []), k] });
  for (const { label, items } of byAccount.values()) {
    lines.push(`  ${c.bold(id(label))} kept its own:`, ...items.map((k) => `    ${say(k.kind).padEnd(7)}  ${say(k.text)}`));
  }
  if (notCopied !== null && !result.note && kept.length === 0) lines.push(`${c.yellow("!")} ${notCopied}`);
  return lines;
}

/** What a stored change leaves to do or to know. `notCopied`: what to say when the stack's other accounts did not all get it. */
function afterLines(t: Target, result: ExtChangeResult, notCopied?: string | null): string[] {
  const lines = copyLines(result, notCopied);
  if (result.held) {
    lines.push(
      `${c.yellow("!")} It is stored, and waits in this session: ${CONVERSATION_COST}`,
      `  apply it now:           agetor claude apply ${t.where}`,
      `  from the next session:  agetor claude apply --next-session ${t.where}`,
    );
  } else if (result.waiting > 0) {
    lines.push(c.dim(`  ${plural(result.waiting, "change")} waiting in this session, taken when its turn ends (now: agetor claude apply ${t.where})`));
  }
  return lines;
}

/** Prints a change: the route's body with `--json`, else `done` and what is left to do. */
function report<T extends ExtChangeResult>(run: Run, t: Target, result: T, done: string): void {
  if (run.json) return emit(run, result);
  ok(done);
  for (const line of afterLines(t, result)) out(line);
}

/**
 * `own`: the change was made in a backup account's own entries, which no copy reaches. `changed` is about every account of the
 * stack: when the first one had it already and another one got it now, that is a change. The first account's file was not
 * written then, so it is not named, and there may be nothing to undo.
 */
async function reportSettings(run: Run, t: Target, result: ExtSettingsResult, done: string, own = false): Promise<void> {
  if (run.json) return emit(run, result);
  if (result.changed) ok(result.backupId === null ? done : `${done} ${c.dim(`(${id(result.path)})`)}`);
  else out(c.dim(`nothing to change: ${id(result.path)} already says so`));
  // A note or a list of what was kept says it already: the stack is read only to say it otherwise.
  const said = Boolean(result.note) || (result.kept?.length ?? 0) > 0;
  for (const line of afterLines(t, result, said ? null : await notCopiedNote(t, result, own))) out(line);
  if (result.backupId !== null) out(c.dim(`  undo: ${suggest(t, "undo", [result.backupId])}`));
}

/**
 * Where a settings change that the stack's other accounts did not get is: on a backup account only (its own entry), or on the
 * first one, not copied to the others. Null when every account has it. The stack is read from the rules list, which reads files
 * only; without it the others are not named.
 */
async function notCopiedNote(t: Target, result: ExtSettingsResult, own: boolean): Promise<string | null> {
  const at = result.writeAccount;
  if (result.mirrored || at === null) return null;
  if (own) return `Changed on ${id(await t.label(at))} only.`;
  const context = await t.ext.rules(t.scope).then((body) => body.context, () => null);
  const name = async (harnessId: string) => id(harnessId === context?.harnessId ? context.harnessLabel : await t.label(harnessId));
  const stack = context?.stack ?? null;
  if (stack && stack.writeAccount !== at) return `Changed on ${await name(at)} only.`;
  const others = await Promise.all((stack?.members ?? []).filter((m) => m !== at).map(name));
  return `Saved on ${await name(at)}. It was not copied to ${others.length > 0 ? others.join(", ") : "the stack's other accounts"}.`;
}

const commandOf = (err: unknown): { command: string; hash: string } | null => {
  if (!(err instanceof ApiError) || err.code !== "ext-confirm-command") return null;
  const { command, hash } = err.body as { command?: unknown; hash?: unknown };
  return typeof command === "string" && typeof hash === "string" ? { command, hash } : null;
};

/**
 * Sends an install or update, and again with the hash of the command it wants to run once that one was confirmed. Another
 * command in the next answer is another question. Null: the user said no.
 */
async function withCommand<T>(run: Run, t: Target, send: (scope: ExtRequestScope, acceptCommand?: string) => Promise<ExtReply<T>>): Promise<T | null> {
  let accepted: string | undefined;
  for (let commands = 0; ; commands++) {
    try {
      return await change(run, t, (scope) => send(scope, accepted));
    } catch (err) {
      const wants = commandOf(err);
      if (!wants || (run.args.has("--yes") ? commands >= MAX_CONFIRMED_COMMANDS : !canAsk(run))) throw err;
      for (const line of commandLines(err as ApiError, wants.command)) (run.json ? errln : out)(line);
      if (!run.args.has("--yes") && !answered(await ask(run, "Run this command?"))) return null;
      accepted = wants.hash;
    }
  }
}

const commandLines = (err: ApiError, command: string): string[] => [`${c.yellow("!")} ${say(err.message)}`, ...block(command, true)];

/** A refusal of a `/claude-ext` route, with what to do about it. Anything else goes to the CLI's own printer. */
function explain(run: Run, err: unknown, t: Target | null): void {
  if (err instanceof Declined) return;
  if (!(err instanceof ApiError)) throw err;
  if (err.status === 404 && err.code === undefined) {
    throw new Error("the running agetor core is older than this CLI. Update it to use 'agetor claude'");
  }
  if (err.status === 0 && run.sent) {
    throw new ApiError(0, err.body, `${err.message}. The change may have been made: look before you try again`);
  }
  if (err.code === undefined) throw err;
  process.exitCode = 1;
  if (run.json && !run.printed) return emit(run, err.body);
  if (run.json) {
    // The command printed its document already, and a second one would make the output no JSON at all.
    for (const line of printableLines(err.message)) errln(line);
    return;
  }

  const body = err.body as { command?: unknown; link?: unknown; path?: unknown; terminal?: unknown; cacheImpact?: CacheImpact };
  const where = t?.where ?? "";
  if (err.code === "ext-confirm-command" && typeof body.command === "string") {
    for (const line of commandLines(err, body.command)) errln(line);
    // With --yes it gave up: each command accepted was followed by another one.
    errln(run.args.has("--yes")
      ? `  Nothing was changed. It asked for another command each time one was accepted, so --yes stopped after ${MAX_CONFIRMED_COMMANDS}. Look at where it comes from before you try again.`
      : "  Run it again with --yes to accept this command.");
    return;
  }
  const replaces = replacesOf(err);
  if (replaces) {
    for (const line of replaceLines(run, err, replaces.replaces)) errln(line);
    const nothing = say(ofThisOne(run, "Nothing was changed"));
    errln(run.args.has("--yes")
      ? `  ${nothing}. The list changed each time it was accepted, so --yes stopped after ${MAX_REPLACE_ROUNDS} lists. Look at the stack's other accounts before you try again.`
      : `  ${nothing}. Run it again with --yes to make the change and replace them.`);
    return;
  }
  for (const line of printableLines(ofThisOne(run, err.message))) errln(c.red(line));
  if (typeof body.link === "string") errln(`  add it by hand: ${id(body.link)}`);
  if (typeof body.path === "string" && !err.message.includes(body.path)) errln(`  file: ${id(body.path)}`);
  if (body.terminal === true && t) errln(`  in a terminal on this account: agetor harness shell ${word(t.harnessId)}`);
  if (err.code === "ext-unsupported") errln(`  the session is from an older Agetor: agetor claude restart ${where}`);
  if (err.code === "ext-held") {
    for (const [what, names] of [["adds", body.cacheImpact?.serversAdded], ["removes", body.cacheImpact?.serversRemoved]] as const) {
      if (names?.length) errln(`  ${what}: ${names.map(id).join(", ")}`);
    }
    errln(`  ${CONVERSATION_COST}`);
    errln(`  apply it now:           agetor claude apply ${where}`);
    errln(`  from the next session:  agetor claude apply --next-session ${where}`);
  }
}

/* ── Servers ────────────────────────────────────────────────────────────── */

const CONNECTION: Record<McpConnectionStatus, string> = {
  connected: c.green("connected"),
  "needs-auth": c.yellow("needs sign-in"),
  failed: c.red("failed"),
  pending: c.dim("connecting"),
  disabled: c.dim("off"),
};

function statusText(row: ServerRow): string {
  if (row.violation) return c.red("running without approval");
  switch (row.status) {
    case "held-new": return c.yellow("needs approval");
    case "held-changed": return c.yellow("changed, needs approval");
    case "rejected": return c.dim("rejected");
    case "approved-waiting": return c.yellow("approved, not running yet");
    case "hidden": return c.dim("hidden");
    case "unidentified": return c.yellow("hidden by a connector");
    case "removed-from-file": return c.yellow("removed from the file, still running");
    case "not-loaded": return c.dim("not loaded in this session");
    default: return CONNECTION[row.status];
  }
}

/** What the table has no room for, one line per thing. */
function serverNotes(row: ServerRow, t: Target): string[] {
  const lines: string[] = [];
  if (row.error) lines.push(`${c.red("!")} ${id(row.name)}: ${say(truncateText(row.error, 400))}`);
  if (row.actions.includes("sign-in")) lines.push(c.dim(`  sign in: ${suggest(t, "mcp login", [row.name])}`));
  if (row.project && (row.project.state === "new" || row.project.state === "changed")) {
    const what = row.project.state === "new" ? "has not been approved" : "changed since it was approved";
    lines.push(`${c.yellow("!")} ${id(row.name)} in ${id(row.project.folder)} ${what}: ${suggest(t, "mcp approve", [row.name])}`);
  }
  if (row.status === "approved-waiting") lines.push(c.dim(`  ${id(row.name)}: ${CONNECTS[row.project?.connects ?? "restart"]}`));
  if (row.hidden) lines.push(c.dim(`  ${id(row.name)}: the plugin ${id(row.hidden.plugin)} has the same server, and that one runs (${id(row.hidden.server)})`));
  if (row.status === "unidentified") {
    lines.push(`${c.yellow("!")} ${id(row.name)} does not run, because a claude.ai connector has the same address. Choose the connector to hide:`);
    for (const connector of row.candidates ?? []) lines.push(`    ${suggest(t, "mcp census", [], `${option("--hide", connector)} ${option("--for", row.name)}`)}`);
  }
  // A connector the user chose to hide, for each plugin server it was chosen for (a running one has no `hidden`): the choice can
  // be changed or taken back, one server at a time.
  const pickedFor = row.pickedFor?.length ? row.pickedFor : row.hidden ? [row.hidden.server] : [];
  const forEach = (server: string) => (pickedFor.length > 1 ? ` for ${id(server)}` : "");
  if (row.actions.includes("pick-connector")) {
    for (const other of (row.candidates ?? []).filter((n) => n !== row.name)) {
      for (const server of pickedFor) {
        lines.push(c.dim(`  hide ${id(other)} instead${forEach(server)}: ${suggest(t, "mcp census", [], `${option("--hide", other)} ${option("--for", server)}`)}`));
      }
    }
  }
  if (row.actions.includes("clear-pick")) {
    if (pickedFor.length === 0) lines.push(c.dim(`  show ${id(row.name)} again: agetor claude mcp census ${t.where}`));
    for (const server of pickedFor) lines.push(c.dim(`  show ${id(row.name)} again${forEach(server)}: ${suggest(t, "mcp census", [], `--clear ${option("--for", server)}`)}`));
  }
  return lines;
}

function contextNotes(context: ExtContext): string[] {
  const note = PROJECT_ACCESS[context.project];
  return note === null ? [] : [c.dim(note)];
}

interface NamedDefinition {
  name: string;
  definition: McpServerDefinition;
}

/**
 * The servers of the JSON on stdin, as Claude would take them. With `name`, the JSON holds that one server; with none, it names
 * each of its servers itself. Its errors name the part that is wrong, never a value. `several`: what to do instead when a name was
 * given and the JSON has more than one.
 */
function definitionsOf(text: string, name: string | null, several: string): NamedDefinition[] {
  const read = parseMcpJsonPaste(text);
  if (!read.ok) throw new Error(read.error);
  if (name === null) {
    if (read.servers.some((s) => s.name === null)) throw new Error("The JSON does not name its server. Give the name: agetor claude mcp add-json <name> - …");
    return read.servers.map((s) => ({ name: s.name!, definition: s.definition }));
  }
  if (read.servers.length > 1) throw new Error(`The JSON holds several servers. ${several}`);
  const [server] = read.servers;
  if (server!.name !== null && server!.name !== name) throw new Error(`The JSON names the server "${id(server!.name)}", not "${id(name)}".`);
  return [{ name, definition: server!.definition }];
}

/** What a mask stands for, and what a key left out of an edited definition or hook means. */
const MASK_RULE = `  A value shown as ${EXT_MASK} keeps what is stored there. A key, header, variable or argument left out is removed.`;

/**
 * What an edited definition or hook takes what it keeps to: its address's host, or its program and what that one runs. Read
 * from the masked definition, and only one word of each: a value typed on stdin to stay out of view (a token in a shell line,
 * code after `node -e`) is never printed. `from`: the stored definition. Under the same command, what changed is said
 * (`whatMoved`), and a package or script is named only when it is what changed.
 */
function destination(definition: Record<string, unknown>, from: unknown): string {
  const shown = redactMcpConfig(definition);
  if (typeof shown.url === "string") {
    const host = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?([^/?#]+)/i.exec(shown.url)?.[1];
    return `sent to ${host === undefined || host.includes(EXT_MASK) ? "the new address" : id(host)}`;
  }
  if (typeof shown.command !== "string") return "sent to the new server";
  // A hook's command is a whole shell line: only its first word is the program. A server's command is the program's path.
  const program = shown.type === "command" ? shown.command.trim().split(/\s+/)[0] ?? "" : shown.command;
  if (program === "" || program.includes(EXT_MASK)) return "given to the new program";
  const moved = shown.type === "command" ? "target" : whatMoved(from, definition);
  const runs = launchedProgram(shown);
  if (moved === "arguments") return `given to ${runs === null ? "the program " : ""}${id(program)}, whose command line or arguments changed`;
  if (runs === null) return `given to the program ${id(program)}`;
  if (/^[^\s'"`$]+$/.test(runs) && !runs.includes(EXT_MASK)) return `given to ${id(program)} ${id(runs)}`;
  return `given to ${id(program)}${moved === "program" ? ", which now starts another program" : ""}`;
}

/**
 * The stored secrets an edit keeps (it sends their masks back) while they go to another address or program
 * (`keptSecretsForNewAddress`), each with where it goes.
 */
const keptLines = (kept: string[], to: Record<string, unknown>, from: unknown): string[] =>
  kept.map((what) =>
    sameEndpoint(from, to)
      ? `  ${c.yellow("!")} The stored ${say(what)} will be kept while these settings name a new address.`
      : `  ${c.yellow("!")} The stored ${say(what)} will be ${destination(to, from)}.`);

/** With `--yes` nothing is asked, but a stored secret that goes somewhere else is still said. */
function sayKept(run: Run, lines: string[]): void {
  if (run.args.has("--yes")) for (const line of lines) (run.json ? errln : out)(line);
}

/** A definition as a confirmation shows it, its secrets masked. Not inside `headersHelper`: it is a command, and `KEY=$(…)` would hide a part of it. */
function shownDefinition(definition: unknown): Record<string, unknown> {
  const { headersHelper } = (definition ?? {}) as { headersHelper?: unknown };
  return { ...redactMcpConfig(definition), ...(headersHelper === undefined ? {} : { headersHelper }) };
}

/** A definition from stdin, as `shownDefinition` shows it. */
function definitionFacts(title: string, definition: McpServerDefinition): string[] {
  return [title, ...jsonBlock(shownDefinition(definition)), `  ${mcpDefinitionNote(definition)}`];
}

/**
 * The stored row of a name, for a verb that needs its scope. A backup account of a stack may hold a name of its own (`own`):
 * `--own` means that one, and without it either may match.
 */
async function storedServer(run: Run, t: Target, name: string, action: "edit" | "remove", scope: ExtConfigScope | undefined) {
  const { servers, context } = await t.ext.servers(t.scope);
  const named = servers.filter((s) => s.name === name);
  // What an edit that stopped half way left (a failed row with no scope that offers Remove) is removed where the edit was made:
  // the remove drops Agetor's copy of the old entry, so it is not put back at the next start.
  const leftover = (s: ServerRow): ExtConfigScope | null =>
    action === "remove" && s.scope === null && s.status === "failed" && (CONFIG_SCOPES as readonly string[]).includes(s.source) ? s.source as ExtConfigScope : null;
  const found = named
    .map((s) => (s.scope === null && leftover(s) !== null ? { ...s, scope: leftover(s) } : s))
    .filter((s): s is ServerRow & { scope: ExtConfigScope } =>
      s.actions.includes(action) && s.scope !== null && (scope === undefined || s.scope === scope) && (!run.args.has("--own") || s.own === true));
  // Edits can leave several copies of one name (in two folders, or beside the server itself). A remove names a place, not a
  // row, and takes all of them there away: rows of one place are one answer.
  const places = new Map(found.map((r) => [`${r.scope}\0${r.own === true}`, r]));
  const rows = action === "remove" ? [...places.values()] : found;
  const verb = action === "edit" ? "edited" : "removed";
  if (rows.length === 1) return { row: rows[0]!, context };
  if (rows.length > 1) {
    const where = rows.map((r) => (r.own ? `${r.scope} only on ${id(context.harnessLabel)}` : r.scope));
    throw new Error(`"${id(name)}" is stored in ${where.join(" and ")}. Say which with --scope${rows.some((r) => r.own) ? " or --own" : ""}`);
  }
  if (named.length > 0) throw new Error(`"${id(name)}" can't be ${verb} here${scope ? ` in "${SCOPE_LABELS[scope]}"` : ""}: it comes from ${id(named[0]!.sourceLabel)}`);
  throw new Error(`there is no server "${id(name)}"`);
}

async function mcpLs(run: Run): Promise<void> {
  const t = await run.connect();
  const body = await t.ext.servers(t.scope);
  if (run.json) return emit(run, body);
  if (body.servers.length === 0) out(c.dim("no MCP servers"));
  else {
    out(table(["name", "status", "from", "scope", "tools"], body.servers.map((s) => [
      c.bold(id(s.displayName ?? s.name)),
      statusText(s),
      s.own ? c.yellow(`only ${id(body.context.harnessLabel)}`) : id(s.sourceLabel),
      s.scope ?? c.dim("-"),
      s.toolCount === null ? "" : String(s.toolCount),
    ])));
  }
  for (const s of body.servers) for (const line of serverNotes(s, t)) out(line);
  if (body.strict) warn(`${STRICT[body.strict]}, so this session started without MCP servers`);
  if (body.holdOff) warn("AGETOR_CLAUDE_EXT_HOLD is off: servers of a repository start without being approved");
  for (const line of contextNotes(body.context)) out(line);
}

/** Flags of `claude mcp add` that carry a value every program on this computer could read here. */
const SECRET_FLAG = /^(?:-[eH].*|--(?:env|header|client-secret)(?:=.*)?)$/s;

const ADD_LINE_FORM =
  `pass the whole command on stdin instead: agetor claude mcp add --line - …   (or a definition as JSON: agetor claude mcp add-json <name> - …)`;

/** The core refuses it too, but only once the change was confirmed and sent. */
function refuseSecretOfProgram(definition: McpServerDefinition, clientSecret: string | undefined): void {
  if (clientSecret !== undefined && typeof definition.url !== "string") throw new Error("--client-secret works only with a server at an address, and this one is a program");
}

async function mcpAdd(run: Run): Promise<void> {
  if (run.args.get("--line") !== "-") throw new Error(`a server is not added from arguments: ${ADD_LINE_FORM}`);
  const { text, clientSecret } = await readWithSecret(run, 'one "claude mcp add …" command');
  const line = parseClaudeMcpAddLine(text);
  if (!line.ok) throw new Error(line.error);
  if (line.kind === "server" && line.needsClientSecret && clientSecret === undefined) {
    throw new Error("this line uses --client-secret: run 'agetor claude mcp add --line - --client-secret', with the secret on a line of its own below the command");
  }
  const scope = scopeFlag(run.args);
  if (line.kind === "connector") {
    const given = clientSecret !== undefined ? "--client-secret" : scope !== undefined ? "--scope" : null;
    if (given !== null) throw new Error(`${given} does not apply to a claude.ai connector: it is added to the claude.ai account, and you sign in to it there. Leave ${given} out`);
  } else refuseSecretOfProgram(line.definition, clientSecret);
  const to = scope ?? (line.kind === "server" ? line.scope : undefined) ?? "user";
  requireConsent(run);
  const t = await run.connect();
  const facts = async (): Promise<string[]> => {
    const context = await contextFor(t);
    if (line.kind === "connector") {
      return [`Add the claude.ai connector ${c.bold(id(line.name))}`, ...block(redactUrl(line.url), true), ...hostLine(line.url), ...(await placeFacts(t, context, null))];
    }
    checkOffered(context, to);
    return [...definitionFacts(`Add the MCP server ${c.bold(id(line.name))}`, line.definition), ...(await placeFacts(t, context, to, { kind: "server", to }))];
  };
  if (!(await consent(run, facts, `Add ${id(line.name)}?`))) return;
  await addServers(run, t, [{ line: text, ...(scope ? { scope } : {}), ...(clientSecret === undefined ? {} : { clientSecret }) }]);
}

/** `add-json <name> -` adds one server; `add-json -` every server the JSON names, one after another. */
async function mcpAddJson(run: Run): Promise<void> {
  const named = run.args.pos.length === 2;
  needsDash(run, named ? 1 : 0);
  const { text, clientSecret } = await readWithSecret(run, named ? "the server's definition as JSON" : 'the servers as JSON: {"mcpServers": {"<name>": {…}, …}}');
  const list = definitionsOf(text, named ? run.args.pos[0]! : null, "Leave the name out to add all of them: agetor claude mcp add-json - …");
  if (list.length > 1 && clientSecret !== undefined) throw new Error("--client-secret is for one server. Add the one that needs it on its own");
  for (const s of list) refuseSecretOfProgram(s.definition, clientSecret);
  const to = scopeFlag(run.args) ?? "user";
  requireConsent(run);
  const t = await run.connect();
  const facts = async (): Promise<string[]> => {
    const context = await contextFor(t);
    checkOffered(context, to);
    return [...list.flatMap((s) => definitionFacts(`Add the MCP server ${c.bold(id(s.name))}`, s.definition)), ...(await placeFacts(t, context, to, { kind: "server", to }))];
  };
  const question = list.length === 1 ? `Add ${id(list[0]!.name)}?` : `Add these ${list.length} servers?`;
  if (!(await consent(run, facts, question))) return;
  const base = { scope: to, ...(clientSecret === undefined ? {} : { clientSecret }) };
  await addServers(run, t, list.map((s) => ({ name: s.name, definition: s.definition, ...base })));
}

/**
 * Sends each add in turn and stops at the first one that fails, so that a server meant to come after another is not added
 * without it. Says what was added before, and what was not tried; when that is not all of them, the command fails (exit 1),
 * and with `--json` its one document is `{added, failed, notTried}`, also when the first one failed. What the answers say about
 * the stack's copy (`note`, `kept`, `mirrored`) is about every server added, not only the last.
 */
async function addServers(run: Run, t: Target, requests: Parameters<Target["ext"]["addServer"]>[1][]): Promise<void> {
  const added: string[] = [];
  const results: ServerAddResponse[] = [];
  let tried = 0;
  const notTried = () => requests.slice(tried).flatMap((r) => (r.name === undefined ? [] : [r.name]));
  for (const request of requests) {
    tried++;
    run.adding = added.length > 0 ? request.name : undefined;
    let result: ServerAddResponse;
    try {
      // A no to a question on the way leaves the servers before it added.
      result = await change(run, t, (scope) => t.ext.addServer(scope, request), added.length > 0 ? `cancelled; added before: ${added.map(id).join(", ")}` : undefined);
    } catch (err) {
      const failed = () => [{ name: request.name ?? "", ...failureOf(err) }];
      if (added.length === 0) {
        // Several servers: the document the usage promises. A refusal the core answered, or no answer to what was sent.
        if (run.json && requests.length > 1 && err instanceof ApiError && (err.code !== undefined || err.status === 0)) {
          process.exitCode = 1;
          return emit(run, { added, failed: failed(), notTried: notTried() });
        }
        const left = notTried();
        if (left.length > 0) errln(`  not added, because it stopped: ${left.map(id).join(", ")}`);
        throw err;
      }
      if (process.exitCode !== 130) process.exitCode = 1;
      const before = mergedAdds(results, added);
      if (err instanceof Declined) {
        out(`  not added: ${[...(request.name === undefined ? [] : [request.name]), ...notTried()].map(id).join(", ")}`);
        for (const line of afterLines(t, before)) out(line);
        return;
      }
      if (run.json) return emit(run, { ...copyOf(before), added, failed: failed(), notTried: notTried() });
      errln(`${c.yellow("!")} added before it stopped: ${added.map(id).join(", ")}`);
      for (const line of copyLines(before)) errln(line);
      const left = notTried();
      if (left.length > 0) errln(`  not added, because it stopped: ${left.map(id).join(", ")}`);
      throw err;
    }
    results.push(result);
    added.push(...result.added);
    if (result.failed.length > 0) break;
  }
  const all = mergedAdds(results, added);
  const left = notTried();
  if (all.failed.length > 0) process.exitCode = 1;
  if (run.json) return emit(run, all.failed.length > 0 ? { ...all, notTried: left } : all);
  for (const name of all.added) ok(`added ${c.bold(id(name))}`);
  for (const f of all.failed) out(`${c.red("✗")} ${id(f.name)}: ${say(f.error)}`);
  if (left.length > 0) out(`  not added, because it stopped: ${left.map(id).join(", ")}`);
  for (const line of afterLines(t, all)) out(line);
}

/** The stack fields of an answer, only those it has. */
function copyOf(result: CopyOutcome): CopyOutcome {
  return {
    ...(result.note === undefined ? {} : { note: result.note }),
    ...(result.mirrored === undefined ? {} : { mirrored: result.mirrored }),
    ...(result.kept === undefined ? {} : { kept: result.kept }),
  };
}

/**
 * The answers of several adds as one: the session's state after the last, every note once, every entry another account kept,
 * and `mirrored` false when any copy left something out (absent when no answer had it).
 */
function mergedAdds(results: ServerAddResponse[], added: string[]): ServerAddResponse {
  const { note: _note, mirrored: _mirrored, kept: _kept, ...last } = results.at(-1)!;
  const notes = [...new Set(results.flatMap((r) => (r.note ? [r.note] : [])))];
  const kept = results.flatMap((r) => r.kept ?? []);
  const told = results.flatMap((r) => (r.mirrored === undefined ? [] : [r.mirrored]));
  return {
    ...last,
    added,
    held: results.some((r) => r.held),
    ...(notes.length > 0 ? { note: notes.join("\n") } : {}),
    ...(told.length > 0 ? { mirrored: told.every(Boolean) } : {}),
    ...(kept.length > 0 ? { kept } : {}),
  };
}

/**
 * A failure for a `--json` document that has more to say than the error: its message, its code when the core gave one, and the
 * list a stack asked about with its `accept`, so that the request can be sent again with it.
 */
function failureOf(err: unknown): { error: string; code?: string; replaces?: StackReplacement[]; accept?: string } {
  if (!(err instanceof ApiError)) return { error: err instanceof Error ? err.message : String(err) };
  // No answer to a change that was sent: it may have been made.
  const error = err.status === 0 ? `${err.message}. The change may have been made: look before you try again` : err.message;
  const asked = replacesOf(err);
  return { error, ...(err.code === undefined ? {} : { code: err.code }), ...(asked ? { replaces: asked.replaces, accept: asked.accept } : {}) };
}

/**
 * What is sent is what is stored (`mergeMaskedDefinition`): the definition on stdin as the confirmation shows it, where only a
 * mask keeps a stored value. A kept secret that goes to another address or program is named first.
 */
async function mcpEdit(run: Run): Promise<void> {
  needsDash(run, 1);
  const name = run.args.pos[0]!;
  const { text, clientSecret } = await readWithSecret(run, "the server's new definition as JSON");
  const [{ definition }] = definitionsOf(text, name, "An edit takes one.") as [NamedDefinition];
  refuseSecretOfProgram(definition, clientSecret);
  requireConsent(run);
  const t = await run.connect();
  const { row, context } = await storedServer(run, t, name, "edit", scopeFlag(run.args));
  const kept = keptLines(keptSecretsForNewAddress(row.config, definition), definition, row.config);
  const facts = async (): Promise<string[]> => [
    `Change the MCP server ${c.bold(id(name))}${row.own ? `, only on ${id(context.harnessLabel)},` : ""} from`,
    ...jsonBlock(shownDefinition(row.config)),
    ...definitionFacts("to", definition),
    MASK_RULE,
    ...kept,
    ...(await placeFacts(t, context, row.scope, { kind: "server", to: row.own ? "own" : row.scope })),
  ];
  sayKept(run, kept);
  if (!(await consent(run, facts, `Change ${id(name)}?`))) return;
  const request = { definition, scope: row.scope, ...(row.own ? { own: true } : {}), ...(clientSecret === undefined ? {} : { clientSecret }) };
  const result = await change(run, t, (scope) => t.ext.editServer(scope, name, request));
  report(run, t, result, `changed ${c.bold(id(name))}`);
}

async function mcpRm(run: Run): Promise<void> {
  const name = run.args.pos[0]!;
  const asked = scopeFlag(run.args);
  const t = await run.connect();
  // With --scope the entry is known without a look; --own then names the backup account's own.
  const { scope, own } = asked === undefined
    ? await storedServer(run, t, name, "remove", undefined).then(({ row }) => ({ scope: row.scope, own: row.own === true }))
    : { scope: asked, own: run.args.has("--own") };
  const result = await change(run, t, (s) => t.ext.removeServer(s, name, { scope, ...(own ? { own: "1" as const } : {}) }));
  report(run, t, result, `removed ${c.bold(id(name))} from "${SCOPE_LABELS[scope]}"${own ? " on this account only" : ""}`);
}

const mcpSwitch = (enabled: boolean) => async (run: Run): Promise<void> => {
  taskOnly(run, "a server is switched on and off for one repository");
  const name = run.args.pos[0]!;
  const t = await run.connect();
  const result = await change(run, t, (s) => t.ext.toggleServer(s, name, { enabled }));
  report(run, t, result, `${c.bold(id(name))} is ${enabled ? "on" : "off"} for this repository on this account, in every task and in the terminal`);
};

/** The status right after a reconnect or a pasted address. A server that did not come up fails the command. */
function reportStatus(run: Run, t: Target, name: string, result: ServerStatusResponse): void {
  if (result.status === "failed") process.exitCode = 1;
  if (run.json) return emit(run, result);
  const status = result.status === null ? "asked to connect; its status is not known" : CONNECTION[result.status];
  out(`${result.status === "connected" ? c.green("✓") : c.yellow("!")} ${c.bold(id(name))}: ${status}`);
  if (result.error) for (const line of block(result.error)) out(line);
  if (result.status === "needs-auth") out(c.dim(`  sign in: ${suggest(t, "mcp login", [name])}`));
}

async function mcpReconnect(run: Run): Promise<void> {
  const name = run.args.pos[0]!;
  const t = await run.connect();
  reportStatus(run, t, name, await change(run, t, (s) => t.ext.reconnectServer(s, name)));
}

async function mcpLogin(run: Run): Promise<void> {
  const name = run.args.pos[0]!;
  const callback = run.args.get("--callback");
  if ([callback !== undefined, run.args.has("--cancel"), run.args.has("--no-wait")].filter(Boolean).length > 1) throw usageError(run.key);
  if (callback !== undefined) {
    const url = (callback === "-" ? await readInput(run, "the address the browser ended on") : callback).trim();
    const t = await run.connect();
    return reportStatus(run, t, name, await change(run, t, (s) => t.ext.signInCallback(s, name, { url })));
  }
  const t = await run.connect();
  if (run.args.has("--cancel")) {
    const result = await t.ext.signInCancel(t.scope, name);
    return run.json ? emit(run, result) : ok(`the sign-in to ${c.bold(id(name))} is cancelled`);
  }

  const start = await t.ext.signIn(t.scope, name);
  if (run.json) emit(run, start);
  if (!start.requiresUserAction) {
    if (!run.json) ok(`${c.bold(id(name))} is signed in already`);
    return;
  }
  if (!run.json) {
    const link = start.authUrl ? linkLines(start.authUrl) : null;
    if (link !== null && !link.ok) {
      // Nobody can finish a sign-in whose address is not shown, so nothing waits for it.
      out(`Claude gave an address to sign in to ${c.bold(id(name))}:`);
      for (const line of link.lines) out(line);
      out(c.dim(`  cancel the sign-in: ${suggest(t, "mcp login", [name], "--cancel")}`));
      process.exitCode = 1;
      return;
    }
    out(`Open this address to sign in to ${c.bold(id(name))}:`);
    for (const line of link?.lines ?? ["  (Claude gave no address)"]) out(line);
    if (start.callbackExpected) {
      out(c.dim(`  If the browser ends on a page that does not load, copy its address and run:`));
      out(c.dim(`  ${suggest(t, "mcp login", [name], "--callback -")}`));
    }
  }
  if (run.args.has("--no-wait")) return;
  if (!run.json) out(c.dim(`waiting until ${when(start.expiresAt)}… (Ctrl+C stops waiting; the sign-in stays open)`));
  await waitForServer(run, t, name, start);
  if (!run.json) ok(`${c.bold(id(name))} is connected`);
}

/** Returns once the server is connected. Throws when it fails, is switched off, or the time Agetor keeps the sign-in open is over. */
async function waitForServer(run: Run, t: Target, name: string, start: SignInStartResponse): Promise<void> {
  const look = async (): Promise<{ status: string | null; error?: string }> => {
    if (start.callbackExpected) {
      const row = (await t.ext.servers(t.scope)).servers.find((s) => s.name === name);
      return { status: row?.status ?? null, ...(row?.error ? { error: row.error } : {}) };
    }
    return settle(run, t, await t.ext.reconnectServer(t.scope, name), true);
  };
  let misses = 0;
  // A server can be listed as failed before its sign-in; only one that fails afterwards says how it ended.
  let waited = false;
  while (nowOf(run)() < start.expiresAt) {
    await sleepOf(run)(start.callbackExpected ? SIGN_IN_POLL_MS : CONNECTOR_POLL_MS);
    let seen: Awaited<ReturnType<typeof look>>;
    try {
      seen = await look();
      misses = 0;
    } catch (err) {
      // A turn runs: the server can be connected again when it ends.
      if (err instanceof ApiError && err.code === "ext-busy") continue;
      if ((await isPassing(run, t, err)) && ++misses < POLL_MISSES) continue;
      throw err;
    }
    if (seen.status === "connected") return;
    if (seen.status === "disabled") throw new Error(`"${id(name)}" is switched off. Switch it on first`);
    if (seen.status === "failed" && waited) throw new Error(`"${id(name)}" did not connect${seen.error ? `: ${seen.error}` : ""}`);
    if (seen.status !== null && seen.status !== "failed") waited = true;
  }
  throw new Error(`the sign-in to "${id(name)}" was not finished in time. Start it again`);
}

async function mcpLogout(run: Run): Promise<void> {
  const name = run.args.pos[0]!;
  const t = await run.connect();
  report(run, t, await change(run, t, (s) => t.ext.signOut(s, name)), `signed out of ${c.bold(id(name))}`);
}

/** The row of a repository's server to decide on, with the folder and fingerprint the decision binds to. */
async function undecided(run: Run, t: Target, name: string, verb: "approve" | "reject") {
  const body = await t.ext.servers(t.scope);
  const folder = run.args.get("--folder");
  const named = body.servers.flatMap((s) => (s.name === name && s.project ? [{ ...s, project: s.project }] : []));
  const rows = named.filter((s) => s.actions.includes(verb) && (folder === undefined || s.project.folder === folder || s.project.folder === fullPath(folder)));
  if (rows.length === 1) return { row: rows[0]!, context: body.context };
  if (rows.length > 1) {
    throw new Error(`"${id(name)}" is in several files. Say which with --folder: ${rows.map((r) => word(r.project.folder)).join(", ")}`);
  }
  if (named.length > 0 && folder === undefined) {
    const { state } = named[0]!.project;
    const why = state === "approved" || state === "rejected" ? `it is ${state} already` : "Agetor could not tell which repository its file belongs to. Try again";
    throw new Error(`"${id(name)}" can't be ${verb === "approve" ? "approved" : "rejected"}: ${why}`);
  }
  const note = PROJECT_ACCESS[body.context.project];
  throw new Error(`no .mcp.json of this repository has a server "${id(name)}"${folder === undefined ? "" : " in that folder"} to ${verb}${note ? `. ${note}` : ""}`);
}

async function mcpApprove(run: Run): Promise<void> {
  taskOnly(run, "an account has no repository");
  requireConsent(run);
  const name = run.args.pos[0]!;
  const t = await run.connect();
  const { row, context } = await undecided(run, t, name, "approve");
  const { project } = row;
  // The file's own text, values included, because this is what starts. The row's `config` may be another one, which still runs.
  const { entry } = project;
  if (entry === undefined) throw new Error(`Agetor was not given the definition of "${id(name)}", so there is nothing to approve. Try again`);
  const facts = async (): Promise<string[]> => [
    `${c.bold(id(name))} is defined in ${id(path.join(project.folder, ".mcp.json"))}`,
    ...(project.state === "changed" ? [`  ${c.yellow("!")} The definition changed since it was approved.`] : []),
    ...jsonBlock(entry),
    `  ${mcpDefinitionNote(entry)}`,
    ...(await placeFacts(t, { ...context, hasConversation: context.hasConversation && project.liveConnect }, null)),
    ...(project.liveConnect ? (context.turnOpen ? ["  It connects when this turn ends."] : []) : ["  It loads from the next session, or after 'agetor claude restart'."]),
  ];
  if (!(await consent(run, facts, `Approve ${id(name)} for this repository?`))) return;
  const result = await change(run, t, (s) => t.ext.approveServer(s, name, { folder: project.folder, fingerprint: project.fingerprint }));
  const then = approvedThen(t, name, result);
  report(run, t, result, `approved ${c.bold(id(name))}${then === "" ? "" : `: ${then}`}`);
  if (result.error && !run.json) warn(`it did not connect: ${say(result.error)}`);
}

/** What happens to a server once it is approved. "Connected" only when its status says so. */
function approvedThen(t: Target, name: string, result: ProjectServerDecisionResponse): string {
  if (result.connects !== "now") return result.connects === null ? "" : CONNECTS[result.connects];
  switch (result.status) {
    case "connected": return "it is connected";
    case "needs-auth": return `it needs a sign-in: ${suggest(t, "mcp login", [name])}`;
    case "pending": return "it is starting";
    case "disabled": return "it is switched off";
    // Said by the warning below, with Claude's reason.
    case "failed": return "";
    default: return "it was started in this session; whether it connected is not known";
  }
}

async function mcpReject(run: Run): Promise<void> {
  taskOnly(run, "an account has no repository");
  const name = run.args.pos[0]!;
  const t = await run.connect();
  const { row: { project } } = await undecided(run, t, name, "reject");
  const result = await change(run, t, (s) => t.ext.rejectServer(s, name, { folder: project.folder, fingerprint: project.fingerprint }));
  report(run, t, result, `rejected ${c.bold(id(name))}: it does not start in this repository`);
}

async function mcpConnectorAdd(run: Run): Promise<void> {
  const [name, url] = run.args.pos as [string, string];
  if (redactUrl(url) !== url) {
    throw new Error("this address holds a user name, a password, a token in its path or a value after the ? or # sign, which other programs could read here. Add the connector on claude.ai instead");
  }
  requireConsent(run);
  const t = await run.connect();
  const facts = async (): Promise<string[]> => [
    `Add the claude.ai connector ${c.bold(id(name))}`,
    ...block(url, true),
    ...hostLine(url),
    "  It is added to the claude.ai account, so it is there on every device that uses it.",
    ...(await placeFacts(t, await contextFor(t), null)),
  ];
  if (!(await consent(run, facts, `Add ${id(name)}?`))) return;
  report(run, t, await change(run, t, (s) => t.ext.addConnector(s, { name, url })), `added the connector ${c.bold(id(name))}`);
}

/** `--hide <connector> --for <server>` picks the connector to hide, `--clear --for <server>` takes the pick back. */
async function mcpCensus(run: Run): Promise<void> {
  const connector = run.args.get("--hide");
  const server = run.args.get("--for");
  const clear = run.args.has("--clear");
  const picks = connector !== undefined || clear;
  if ((connector !== undefined && clear) || picks !== (server !== undefined) || (picks && run.args.has("--check"))) throw usageError(run.key);
  const t = await run.connect();
  const body = server !== undefined
    ? await change(run, t, (s) => t.ext.pickConnector(s, { connector: connector ?? null, server }))
    : run.args.has("--check") ? await change(run, t, (s) => t.ext.checkCensus(s)) : await t.ext.census(t.scope);
  if (run.json) return emit(run, body);
  if (clear) ok(`the connector chosen for ${c.bold(id(server!))} is shown again`);
  if (!body.census) return out(c.dim(`not checked yet: agetor claude mcp census --check ${t.where}`));
  for (const line of censusLines(body.census, t)) out(line);
}

function censusLines(census: CensusRecord, t: Target): string[] {
  // 0: a running session found a duplicate before any check ran.
  const lines = [c.dim(census.checkedAt === 0 ? `not checked yet: agetor claude mcp census --check ${t.where}` : `checked ${new Date(census.checkedAt).toLocaleString()}`)];
  const free = census.connectors.filter((n) => !census.hidden.some((h) => h.connector === n));
  for (const h of census.hidden) {
    lines.push(`${c.bold(id(h.connector))} is hidden: the plugin ${id(h.plugin)} has the same server, ${id(h.server)}${h.picked ? c.dim(" (your choice)") : ""}`);
    if (!h.picked) continue;
    for (const other of free) lines.push(c.dim(`    hide ${id(other)} instead: ${suggest(t, "mcp census", [], `${option("--hide", other)} ${option("--for", h.server)}`)}`));
    lines.push(c.dim(`    show it again: ${suggest(t, "mcp census", [], `--clear ${option("--for", h.server)}`)}`));
  }
  for (const u of census.unidentified) {
    lines.push(`${c.yellow("!")} ${id(u.server)} does not run, because a claude.ai connector has the same address. Choose the connector to hide:`);
    for (const connector of free) lines.push(`    ${suggest(t, "mcp census", [], `${option("--hide", connector)} ${option("--for", u.server)}`)}`);
  }
  if (census.hidden.length === 0 && census.unidentified.length === 0) lines.push("no connector stands in for a plugin's server");
  return lines;
}

/* ── Plugins and marketplaces ───────────────────────────────────────────── */

async function pluginLs(run: Run): Promise<void> {
  const t = await run.connect();
  const body = await t.ext.plugins(t.scope);
  if (run.json) return emit(run, body);
  if (body.installed.length === 0) out(c.dim("no plugins installed"));
  else {
    out(table(["plugin", "state", "version", "scope", "description"], body.installed.map((r) => [
      c.bold(id(r.id)),
      r.error ? c.red("error") : r.enabled ? c.green("on") : c.dim("off"),
      r.version === null ? "" : id(r.version),
      r.scope,
      say(truncateText(r.description ?? "", 70)),
    ])));
  }
  for (const r of body.installed) if (r.error) out(`${c.red("!")} ${id(r.id)}: ${say(truncateText(r.error, 400))}`);
  const have = new Set(body.installed.map((r) => r.id));
  const more = body.available.filter((r) => !have.has(r.id));
  if (more.length > 0) {
    out();
    out(table(["available", "version", "description"], more.map((r) => [id(r.id), id(r.version ?? ""), say(truncateText(r.description ?? "", 70))])));
  }
  for (const line of contextNotes(body.context)) out(line);
}

/** The marketplace's own words about a plugin, quoted as theirs and never as what Agetor found in it. */
const marketplaceWords = (description: string | undefined): string[] =>
  description ? ["  In the marketplace's words:", `  ${c.dim("│")} “${say(description)}”`] : [];

/** Where an installed plugin is, for the verbs that act there. */
async function pluginScope(run: Run, t: Target, plugin: string): Promise<ExtConfigScope> {
  const asked = scopeFlag(run.args);
  if (asked) return asked;
  const rows = (await t.ext.plugins(t.scope)).installed.filter((r) => r.id === plugin);
  if (rows.length === 0) throw new Error(`"${id(plugin)}" is not installed here. A plugin is named <plugin>@<marketplace>, as 'agetor claude plugin ls' shows it`);
  const scopes = rows.flatMap((r) => (r.scope === "managed" ? [] : [r.scope]));
  if (scopes.length === 0) throw new Error(`"${id(plugin)}" is managed by your organization and can't be changed here`);
  if (scopes.length > 1) throw new Error(`"${id(plugin)}" is installed in ${scopes.join(" and ")}. Say which with --scope`);
  return scopes[0]!;
}

async function pluginInstall(run: Run): Promise<void> {
  const plugin = run.args.pos[0]!;
  const to = scopeFlag(run.args) ?? "user";
  requireConsent(run);
  const t = await run.connect();
  const facts = async (): Promise<string[]> => {
    const [details, context] = await Promise.all([
      t.ext.pluginDetails(t.scope, plugin).catch((err: unknown) => {
        // As in the app: what it holds could not be read is a fact to decide on. No answer at all is not.
        if (err instanceof ApiError && err.code !== undefined && err.status !== 503) return err;
        throw err;
      }),
      contextFor(t),
    ]);
    checkOffered(context, to);
    return [
      `Install the plugin ${c.bold(id(plugin))}`,
      ...(details instanceof ApiError
        ? [`  ${c.yellow("!")} Where this plugin comes from and what it contains could not be read:`, ...block(details.message)]
        : [
          `  from     ${details.source === null ? "Claude Code does not say where it comes from" : sourceText(details.source)}`,
          ...marketplaceWords(details.description),
          ...block(details.text),
        ]),
      `  ${PLUGIN_WARNING}`,
      ...(await placeFacts(t, context, to, { kind: "plugin", to })),
    ];
  };
  if (!(await consent(run, facts, `Install ${id(plugin)}?`))) return;
  const result = await withCommand(run, t, (s, acceptCommand) => t.ext.installPlugin(s, { plugin, scope: to, ...(acceptCommand ? { acceptCommand } : {}) }));
  if (result === null) return;
  report(run, t, result, `installed ${c.bold(id(result.id))}`);
  if (result.needsOptions && !run.json) warn(`it has options that need a value: ${suggest(t, "plugin options", [result.id])}`);
}

async function pluginUpdate(run: Run): Promise<void> {
  const plugin = run.args.pos[0]!;
  const t = await run.connect();
  const scope = await pluginScope(run, t, plugin);
  const result = await withCommand(run, t, (s, acceptCommand) => t.ext.updatePlugin(s, plugin, { scope, ...(acceptCommand ? { acceptCommand } : {}) }));
  if (result === null) return;
  const shown = c.bold(id(plugin));
  // Absent: Claude Code ran the update and did not say whether there was a newer version.
  const done = result.changed === true ? `updated ${shown}` : result.changed === false ? `${shown} is already up to date` : `ran the update of ${shown}; whether a newer version was installed is not known`;
  report(run, t, result, done);
}

const pluginAct = (route: "enablePlugin" | "disablePlugin" | "uninstallPlugin", done: string) => async (run: Run): Promise<void> => {
  const plugin = run.args.pos[0]!;
  const t = await run.connect();
  const scope = await pluginScope(run, t, plugin);
  report(run, t, await change(run, t, (s) => t.ext[route](s, plugin, { scope })), `${done} ${c.bold(id(plugin))}`);
};

function optionLines(o: PluginOption): string[] {
  const shown = (value: PluginOption["value"]): string => say(Array.isArray(value) ? value.join(", ") : String(value));
  const state = o.sensitive ? (o.configured ? "set, not shown" : "not set") : o.value !== undefined ? shown(o.value) : o.default !== undefined ? `${shown(o.default)} (default)` : "not set";
  const needed = o.required && !o.configured && o.default === undefined;
  return [
    `${c.bold(id(o.key))}  ${c.dim(o.type)}  ${needed ? c.yellow("needs a value") : state}`,
    `  ${say(o.label)}${o.description ? c.dim(`: ${say(o.description)}`) : ""}`,
    ...(o.choices ? [`  one of: ${o.choices.map(id).join(", ")}`] : []),
  ];
}

/** `-` sets options from a JSON object on stdin; `--clear <key>`, given once per option, takes a stored value away. */
async function pluginOptions(run: Run): Promise<void> {
  const plugin = run.args.pos[0]!;
  const clear = [...new Set(run.args.all("--clear"))];
  if (run.args.pos.length === 1 && clear.length === 0) {
    const t = await run.connect();
    const body = await t.ext.pluginOptions(t.scope, plugin);
    if (run.json) return emit(run, body);
    if (body.options.length === 0) return out(c.dim(`${id(body.id)} has no options`));
    for (const o of body.options) for (const line of optionLines(o)) out(line);
    out(c.dim(`set some with a JSON object on stdin: ${suggest(t, "plugin options", [plugin, "-"])}`));
    const stored = body.options.find((o) => o.configured);
    if (stored) out(c.dim(`take a stored value away: ${suggest(t, "plugin options", [plugin], option("--clear", stored.key))}`));
    return;
  }
  let values: Record<string, string | number | boolean | string[]> = {};
  if (run.args.pos.length === 2) {
    needsDash(run, 1);
    const what = 'a JSON object with the options to change, as {"<option>": <value>}';
    const read = parseJsonObject(await readInput(run, what), what);
    const wrong = Object.entries(read).find(([, v]) => !["string", "number", "boolean"].includes(typeof v) && !(Array.isArray(v) && v.every((x) => typeof x === "string")));
    if (wrong) throw new Error(`the value of "${id(wrong[0])}" must be text, a number, true or false, or a list of texts`);
    values = read as typeof values;
  }
  const both = clear.find((key) => Object.hasOwn(values, key));
  if (both !== undefined) throw new Error(`"${id(both)}" is both set and cleared. Say one of them`);
  const t = await run.connect();
  const result = await change(run, t, (s) => t.ext.savePluginOptions(s, plugin, { values, ...(clear.length > 0 ? { clear } : {}) }));
  const saved = Object.keys(values).length;
  const what = [...(saved > 0 ? [`saved ${plural(saved, "option")}`] : []), ...(clear.length > 0 ? [`cleared ${clear.map(id).join(", ")}`] : [])];
  report(run, t, result, `${what.join(" and ")} of ${c.bold(id(plugin))}`);
  if (run.json) return;
  for (const n of result.notSaved ?? []) warn(`${id(n.label)} did not take the secret values (${say(n.message)}). To change them there too, save the options again.`);
}

async function pluginDetails(run: Run): Promise<void> {
  const t = await run.connect();
  const body = await t.ext.pluginDetails(t.scope, run.args.pos[0]!);
  if (run.json) return emit(run, body);
  out(`${c.bold(id(body.id))}${body.source === null ? "" : c.dim(`  from ${sourceText(body.source)}`)}`);
  for (const line of marketplaceWords(body.description)) out(line);
  for (const line of printableLines(body.text.replace(/\s+$/, ""))) out(line);
}

/** An address git is given. What signs in to it has no place in arguments (`gitAddressCredentials`, which the core asks too). */
function refuseCredentials(source: string): void {
  const held = gitAddressCredentials(source);
  if (held !== null) throw new Error(`this address holds ${held}, which every program on this computer could read here. Use the address without it and let git sign in`);
}

async function marketplaceLs(run: Run): Promise<void> {
  const t = await run.connect();
  const body = await t.ext.plugins(t.scope);
  if (run.json) return emit(run, body);
  if (body.marketplaces.length === 0) return out(c.dim("no marketplaces"));
  out(table(["marketplace", "source", "updated"], body.marketplaces.map((m) => [
    c.bold(id(m.name)), sourceText(m.source), m.updatedAt === undefined ? "" : new Date(m.updatedAt).toLocaleDateString(),
  ])));
}

async function marketplaceAdd(run: Run): Promise<void> {
  const typed = run.args.pos[0]!;
  // `owner/repository` is an address, so only a path that says it is one is read from the shell's folder.
  const source = /^(?:~|\.\.?)(?:[\\/]|$)/.test(typed) ? fullPath(typed) : typed;
  refuseCredentials(source);
  const to = scopeFlag(run.args) ?? "user";
  requireConsent(run);
  const t = await run.connect();
  const facts = async (): Promise<string[]> => {
    const context = await contextFor(t);
    checkOffered(context, to);
    return ["Add the marketplace at", ...block(source, true), "  Plugins from it can then be installed. Adding it installs nothing.", ...(await placeFacts(t, context, to, { kind: "plugin", to }))];
  };
  if (!(await consent(run, facts, "Add this marketplace?"))) return;
  const result = await change(run, t, (s) => t.ext.addMarketplace(s, { source, scope: to }));
  report(run, t, result, `added the marketplace ${c.bold(id(result.name ?? source))}`);
}

/**
 * Claude Code uninstalls a marketplace's plugins with it, here and for other repositories, and their saved options, secrets and
 * data go too. Those are named and asked about first; when they could not be read, that is said and asked about instead.
 */
async function marketplaceRm(run: Run): Promise<void> {
  const name = run.args.pos[0]!;
  const t = await run.connect();
  const list = await t.ext.plugins(t.scope).catch((err: unknown) => {
    if (err instanceof ApiError && err.status !== 401 && err.status !== 404) return null;
    throw err;
  });
  const here = list?.installed.filter((r) => r.marketplace === name) ?? [];
  const elsewhere = list?.elsewhere.filter((r) => r.marketplace === name) ?? [];
  if (list === null || here.length + elsewhere.length > 0) {
    requireConsent(run);
    const facts = (): string[] => [
      `Remove the marketplace ${c.bold(id(name))}`,
      ...(list === null
        ? [`  ${c.yellow("!")} Which installed plugins come from it could not be read. Claude Code uninstalls those with it.`]
        : [
          "  Claude Code uninstalls these plugins with it:",
          ...here.map((r) => `    ${c.bold(id(r.id))}  ${r.scope === "managed" ? "your organization" : SCOPE_LABELS[r.scope]}`),
          ...elsewhere.map((r) => `    ${c.bold(id(r.id))}  ${SCOPE_LABELS[r.scope]}, for ${r.folder === "" ? "a repository whose folder Claude Code does not name" : id(r.folder)}`),
        ]),
      "  Their saved options, secrets and data go with them.",
    ];
    if (!(await consent(run, facts, `Remove ${id(name)}${list === null ? "" : " and these plugins"}?`))) return;
  }
  report(run, t, await change(run, t, (s) => t.ext.removeMarketplace(s, name)), `removed the marketplace ${c.bold(id(name))}`);
}

async function marketplaceUpdate(run: Run): Promise<void> {
  const name = run.args.pos[0]!;
  const t = await run.connect();
  report(run, t, await change(run, t, (s) => t.ext.updateMarketplace(s, name)), `updated the marketplace ${c.bold(id(name))}`);
}

/* ── Skills ─────────────────────────────────────────────────────────────── */

function printProblems(problems: ExtFileProblem[]): void {
  for (const f of problems) {
    warn(
      f.code === "ext-settings-symlink"
        ? `${id(f.path)} is reached through a link to another place, so a change could land in another file; Agetor lists it and does not change it`
        : f.code === "ext-settings-unknown-location"
          ? `Agetor could not tell where Claude keeps "Only me, this repository" for this task, so what it holds may be missing here`
          : `${id(f.path)} is not valid JSON, so what it holds is not listed`,
    );
  }
}

async function skillsLs(run: Run): Promise<void> {
  const t = await run.connect();
  const body = await t.ext.skills(t.scope);
  if (run.json) return emit(run, body);
  if (body.skills.length === 0) out(c.dim("no skills"));
  else {
    out(table(["skill", "state", "from", "tokens", "description", "folder"], body.skills.map((s) => [
      c.bold(id(s.name)),
      s.state === "on" ? c.green("on") : c.dim(s.state),
      id(s.sourceLabel),
      s.tokens === null ? "" : String(s.tokens),
      say(truncateText(s.description, 60)),
      s.path === null ? "" : c.dim(id(s.path)),
    ])));
  }
  printProblems(body.problems);
  for (const line of contextNotes(body.context)) out(line);
}

async function skillsReload(run: Run): Promise<void> {
  const t = await run.connect();
  const result = await change(run, t, (s) => t.ext.reloadSkills(s));
  report(run, t, result, `reloaded: ${plural(result.count, "skill")}`);
}

async function skillsSet(run: Run): Promise<void> {
  const name = run.args.pos[0]!;
  const state = oneOf("<state>", run.args.pos[1], SKILL_STATES)!;
  const asked = scopeFlag(run.args);
  const t = await run.connect();
  const stateScope = async (): Promise<ExtConfigScope> => {
    const row = (await t.ext.skills(t.scope)).skills.find((s) => s.name === name);
    if (!row) throw new Error(`there is no skill "${id(name)}"`);
    if (!row.actions.includes("set-state")) throw new Error(`"${id(name)}" can't be switched: it comes from ${id(row.sourceLabel)}`);
    return row.stateScope;
  };
  const scope = asked ?? (await stateScope());
  await reportSettings(run, t, await change(run, t, (s) => t.ext.setSkillState(s, name, { state, scope })), `${c.bold(id(name))} is ${state} in "${SCOPE_LABELS[scope]}"`);
}

async function skillsCreate(run: Run): Promise<void> {
  needsDash(run, 1);
  const name = run.args.pos[0]!;
  const description = run.args.get("--description");
  if (description === undefined) throw usageError(run.key);
  const scope = oneOf("--scope", run.args.get("--scope"), SKILL_SCOPES) ?? "user";
  const body = await readInput(run, "the skill's text");
  const t = await run.connect();
  const result = await change(run, t, (s) => t.ext.createSkill(s, { name, description, body, scope }));
  report(run, t, result, `created the skill ${c.bold(id(result.name))} ${c.dim(`(${id(result.path)})`)}`);
}

const size = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/**
 * Shows each skill with what it turns on beyond instructions (hooks, tools allowed without asking, commands run as it loads),
 * every file, and the folders left out with why; `--show-text` adds each `SKILL.md` whole. `--only <name>`, once per skill,
 * imports those alone.
 */
async function skillsImport(run: Run): Promise<void> {
  const typed = run.args.pos[0]!;
  const scope = oneOf("--scope", run.args.get("--scope"), SKILL_SCOPES) ?? "user";
  const only = [...new Set(run.args.all("--only"))];
  refuseCredentials(typed);
  requireConsent(run);
  const t = await run.connect();
  // The same two address forms the core clones from; everything else is a folder of this computer.
  const git = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) || /^[\w.-]+@[\w.-]+:/.test(typed);
  // Copies the files into a snapshot of Agetor's own. Nothing of the account or the repository changes yet.
  const preview = await settle(run, t, await t.ext.previewSkillImport(t.scope, git ? { git: typed } : { path: fullPath(typed) }));
  const missing = only.filter((n) => !preview.skills.some((s) => s.name === n));
  if (missing.length > 0) {
    const has = preview.skills.length === 0 ? "none" : preview.skills.map((s) => id(s.name)).join(", ");
    throw new Error(`${id(preview.source)} has no skill ${missing.map((n) => `"${id(n)}"`).join(", ")}. Its skills: ${has}`);
  }
  const chosen = only.length === 0 ? preview.skills : preview.skills.filter((s) => only.includes(s.name));
  const inChosen = (file: string): boolean => chosen.some((s) => s.folder === "" || file === s.folder || file.startsWith(`${s.folder}/`));
  const files = preview.files.filter((f) => inChosen(f.path));
  const facts = async (): Promise<string[]> => {
    const context = await contextFor(t);
    checkOffered(context, scope);
    return [
      `Import ${plural(chosen.length, "skill")} from ${id(preview.source)}`,
      ...chosen.flatMap((s) => [
        `  ${c.bold(id(s.name))}  ${say(s.description)}`,
        ...s.turnsOn.map((on) => `    ${c.yellow("!")} ${say(on)}`),
        ...(run.args.has("--show-text") ? block(s.text) : [c.dim(`    its SKILL.md: ${plural(s.text.split("\n").length, "line")}, shown with --show-text`)]),
      ]),
      `  ${plural(files.length, "file")}:`,
      ...files.map((f) => `  ${c.dim("│")} ${id(f.path)}  ${c.dim(size(f.size))}${f.executable || f.script ? c.yellow("  can run") : ""}`),
      ...(preview.skipped.length > 0 ? ["  left out:", ...preview.skipped.map((k) => `    ${id(k.folder)}: ${say(k.reason)}`)] : []),
      "  Claude follows what a skill says and may run its scripts. Read them first.",
      ...(await placeFacts(t, context, scope, { kind: "skill", to: scope })),
    ];
  };
  if (!(await consent(run, facts, `Import ${chosen.map((s) => id(s.name)).join(", ")}?`))) return;
  const request = { previewId: preview.previewId, scope, ...(only.length > 0 ? { names: chosen.map((s) => s.name) } : {}) };
  const result = await change(run, t, (s) => t.ext.importSkills(s, request));
  report(run, t, result, `imported ${result.names.map(id).join(", ")}`);
}

/* ── Permissions ────────────────────────────────────────────────────────── */

async function permissionsLs(run: Run): Promise<void> {
  const t = await run.connect();
  const body = await t.ext.rules(t.scope);
  if (run.json) return emit(run, body);
  const from = (row: { source: string; path: string | null; sourceLabel: string }): string[] => [scopeCell(row), row.path === null ? id(row.sourceLabel) : c.dim(id(row.path))];
  if (body.rules.length === 0) out(c.dim("no permission rules"));
  else {
    const tone = { allow: c.green, ask: c.yellow, deny: c.red };
    out(table(["behavior", "rule", "scope", "file"], BEHAVIORS.flatMap((b) =>
      body.rules.filter((r) => r.behavior === b).map((r) => [tone[b](b), id(r.rule), ...from(r)]))));
  }
  if (body.folders.length > 0) {
    out();
    out(table(["extra folder", "scope", "file"], body.folders.map((f) => [id(f.folder), ...from(f)])));
  }
  if (body.managedOnly) warn("your organization allows only its own rules: the others are listed and have no effect");
  printProblems(body.problems);
  for (const line of contextNotes(body.context)) out(line);
}

/** An entry only a backup account of a stack has is marked so: a change made for the stack does not reach it. */
const scopeCell = (row: { source: string; sourceLabel: string }): string => (row.source === "own" ? c.yellow(id(row.sourceLabel)) : row.source);

const behaviorArg = (run: Run): RuleBehavior => oneOf("<behavior>", run.args.pos[0], BEHAVIORS)!;

async function permissionsAdd(run: Run): Promise<void> {
  const behavior = behaviorArg(run);
  const rule = run.args.pos[1]!;
  const scope = scopeFlag(run.args) ?? "user";
  const t = await run.connect();
  await reportSettings(run, t, await change(run, t, (s) => t.ext.addRule(s, { behavior, rule, scope })), `${behavior} ${c.bold(id(rule))} in "${SCOPE_LABELS[scope]}"`);
}

/** The one file an entry is in. `--scope` says which when there are several, `--own` a backup account's own file. */
function entryTarget(rows: { source: string; actions: readonly string[]; sourceLabel: string }[], what: string): SettingsTargetKind {
  const editable = rows.filter((r) => r.actions.includes("remove")).map((r) => r.source as SettingsTargetKind);
  if (editable.length === 1) return editable[0]!;
  if (editable.length > 1) {
    const own = editable.includes("own");
    throw new Error(`${what} is in ${editable.map((k) => (k === "own" ? "this account's own settings" : k)).join(" and ")}. Say which with --scope${own ? " or --own" : ""}`);
  }
  throw new Error(rows.length > 0 ? `${what} can't be removed here: it comes from ${id(rows[0]!.sourceLabel)}` : `there is no ${what}`);
}

/** `--own`: the entry only this backup account of a stack has. */
function targetFlag(run: Run): SettingsTargetKind | undefined {
  const scope = oneOf("--scope", run.args.get("--scope"), SETTINGS_TARGETS);
  if (!run.args.has("--own")) return scope;
  if (scope !== undefined) throw usageError(run.key);
  return "own";
}

async function permissionsRm(run: Run): Promise<void> {
  const behavior = behaviorArg(run);
  const rule = run.args.pos[1]!;
  const asked = targetFlag(run);
  const t = await run.connect();
  const source = asked ?? entryTarget((await t.ext.rules(t.scope)).rules.filter((r) => r.behavior === behavior && r.rule === rule), `${behavior} rule "${id(rule)}"`);
  await reportSettings(run, t, await change(run, t, (s) => t.ext.removeRule(s, { behavior, rule, source })), `removed ${behavior} ${c.bold(id(rule))}`, source === "own");
}

async function permissionsAddDir(run: Run): Promise<void> {
  const folder = fullPath(run.args.pos[0]!);
  const scope = scopeFlag(run.args) ?? "user";
  const t = await run.connect();
  await reportSettings(run, t, await change(run, t, (s) => t.ext.addFolder(s, { folder, scope })), `Claude may also work in ${c.bold(id(folder))}`);
}

async function permissionsRmDir(run: Run): Promise<void> {
  const typed = run.args.pos[0]!;
  const asked = targetFlag(run);
  const t = await run.connect();
  const { folders } = await t.ext.rules(t.scope);
  // As the file has it first: an entry may be `~/notes` or relative, and is removed by its own text.
  const folder = folders.some((f) => f.folder === typed) ? typed : fullPath(typed);
  const scope = asked ?? entryTarget(folders.filter((f) => f.folder === folder), `extra folder "${id(folder)}"`);
  await reportSettings(run, t, await change(run, t, (s) => t.ext.removeFolder(s, { folder, scope })), `removed ${c.bold(id(folder))}`, scope === "own");
}

/* ── Hooks ──────────────────────────────────────────────────────────────── */

/** Names a hook by what it is, not by its place in the list: a list that changed meanwhile never points at another hook. */
export function hookId(row: HookEntry & { source: string }): string {
  return createHash("sha256").update(JSON.stringify([row.source, row.event, row.matcher, row.config])).digest("hex").slice(0, 10);
}

async function hooksLs(run: Run): Promise<void> {
  const t = await run.connect();
  const body = await t.ext.hooks(t.scope);
  if (run.json) return emit(run, body);
  if (body.hooks.length === 0) out(c.dim("no hooks"));
  else {
    out(table(["id", "event", "matcher", "type", "scope", "runs"], body.hooks.map((h) => [
      h.actions.length > 0 ? hookId(h) : c.dim("read-only"),
      c.bold(id(h.event)),
      id(h.matcher),
      id(h.type),
      h.source === "plugin" ? id(h.sourceLabel) : scopeCell(h),
      say(truncateText(h.text, 120)),
    ])));
  }
  if (body.allDisabled) {
    // The organization's own may still run, as Claude counts them: none, some, or nobody said (as `allDisabledLine` in the app).
    const still = body.managedStillRun;
    const whose = still === null
      ? "yours are listed and do not run; your organization's may still run"
      : still === 0 ? "they are listed and none runs" : `they are listed and ${plural(still, "hook")} of your organization still ${still === 1 ? "runs" : "run"}`;
    warn(`hooks are switched off (disableAllHooks): ${whose}`);
  }
  if (body.policyOnly) warn(`your organization lets only ${body.policyOnly === "managed" ? "its own hooks" : "its own and plugins' hooks"} run`);
  printProblems(body.problems);
  for (const line of contextNotes(body.context)) out(line);
}

const HOOK_FORM = 'one hook as JSON: {"event": "PostToolUse", "matcher": "Edit", "config": {"type": "command", "command": "…"}}';

function readHook(text: string): HookEntry {
  const { event, matcher = "", config, ...rest } = parseJsonObject(text, HOOK_FORM);
  if (typeof event !== "string" || typeof matcher !== "string" || typeof config !== "object" || config === null || Array.isArray(config) || Object.keys(rest).length > 0) {
    throw new Error(`stdin must hold ${HOOK_FORM}`);
  }
  return { event, matcher, config: config as Record<string, unknown> };
}

/** The whole hook, its command as written: the user confirms what will run. A header's value and an address's secrets are masked. */
const hookFacts = (title: string, hook: HookEntry): string[] => [
  title,
  `  event    ${id(hook.event)}`,
  `  matcher  ${hook.matcher === "" ? "every time" : id(hook.matcher)}`,
  ...jsonBlock(redactHookConfig(hook.config)),
];

async function hooksAdd(run: Run): Promise<void> {
  needsDash(run, 0);
  const hook = readHook(await readInput(run, HOOK_FORM));
  const scope = scopeFlag(run.args) ?? "user";
  requireConsent(run);
  const t = await run.connect();
  const facts = async (): Promise<string[]> => {
    const context = await contextFor(t);
    checkOffered(context, scope);
    return [...hookFacts("Add this hook", hook), "  A hook runs on this computer with your permissions, without asking.", ...(await placeFacts(t, context && { ...context, hasConversation: false }, scope, { kind: "settings", to: scope }))];
  };
  if (!(await consent(run, facts, "Add this hook?"))) return;
  await reportSettings(run, t, await change(run, t, (s) => t.ext.addHook(s, { ...hook, scope })), `added a hook on ${c.bold(id(hook.event))}`);
}

async function storedHook(t: Target, wanted: string, action: "edit" | "remove"): Promise<{ row: HookRow & { source: SettingsTargetKind }; context: ExtContext }> {
  const body = await t.ext.hooks(t.scope);
  const row = body.hooks.find((h) => h.actions.includes(action) && hookId(h) === wanted);
  if (!row) throw new Error("there is no hook with that id, or it changed. 'agetor claude hooks ls' shows the ids");
  return { row: row as HookRow & { source: SettingsTargetKind }, context: body.context };
}

const entryOf = (row: HookRow): HookEntry => ({ event: row.event, matcher: row.matcher, config: row.config });

async function hooksEdit(run: Run): Promise<void> {
  needsDash(run, 1);
  const next = readHook(await readInput(run, HOOK_FORM));
  requireConsent(run);
  const t = await run.connect();
  const { row, context } = await storedHook(t, run.args.pos[0]!, "edit");
  // What is sent is what is stored (`mergeMaskedHook`): only a mask keeps a stored header or address.
  const kept = keptLines(keptHookSecretsForNewAddress(row.config, next.config), next.config, row.config);
  const facts = async (): Promise<string[]> => [
    ...hookFacts("Change this hook", entryOf(row)),
    ...hookFacts("to", next),
    MASK_RULE,
    ...kept,
    "  A hook runs on this computer with your permissions, without asking.",
    ...(await placeFacts(t, { ...context, hasConversation: false }, null, { kind: "settings", to: row.source })),
    `  kept in  ${id(row.path ?? row.sourceLabel)}`,
  ];
  sayKept(run, kept);
  if (!(await consent(run, facts, "Change this hook?"))) return;
  const result = await change(run, t, (s) => t.ext.updateHook(s, { source: row.source, expect: entryOf(row), next }));
  await reportSettings(run, t, result, `changed the hook on ${c.bold(id(next.event))}`, row.source === "own");
}

async function hooksRm(run: Run): Promise<void> {
  const t = await run.connect();
  const { row } = await storedHook(t, run.args.pos[0]!, "remove");
  const result = await change(run, t, (s) => t.ext.removeHook(s, { source: row.source, expect: entryOf(row) }));
  await reportSettings(run, t, result, `removed the hook on ${c.bold(id(row.event))}`, row.source === "own");
}

/* ── Account and session ────────────────────────────────────────────────── */

const accountName = (a: Pick<AccountResponse, "label" | "account">): string => `${id(a.label)}${a.account?.email ? ` (${id(a.account.email)})` : ""}`;

async function status(run: Run): Promise<void> {
  const t = await run.connect();
  const body = await t.ext.account(t.scope);
  if (run.json) return emit(run, body);
  const plan = [body.account?.organization, body.account?.subscriptionType].flatMap((v) => (v ? [id(v)] : []));
  out(`${c.bold(accountName(body))}${plan.length > 0 ? c.dim(`  ${plan.join(", ")}`) : ""}`);
  if (body.account === null) warn(`nobody is signed in: agetor claude login ${t.where}`);
  if (body.claudeVersion) out(c.dim(`Claude Code ${id(body.claudeVersion)}`));
  for (const section of body.sections) {
    out();
    out(c.bold(say(section.title)));
    for (const row of section.rows) out(`  ${say(row.label)}: ${say(row.value)}`);
  }
  if (body.stack) {
    out();
    out(c.bold("Stack"));
    for (const a of body.stack.accounts) {
      out(`  ${id(a.label)}${a.isWriteAccount ? c.dim(" (changes are made here and copied to the others)") : ""}`);
      if (a.neverConnected.length > 0) out(c.yellow(`    never connected here, may need a sign-in: ${a.neverConnected.map(id).join(", ")}`));
    }
    const { accounts, writeAccount } = body.stack;
    const first = accounts.find((a) => a.harnessId === writeAccount)?.label ?? writeAccount;
    if (!body.stack.mirrorsSettings) out(c.dim(`  rules and hooks stay on ${id(first)}; this stack does not copy them`));
  }
  if (body.signIn === "open") warn("a sign-in is open");
  if (body.signIn === "failed") warn(`the last sign-in failed: ${say(body.signInError ?? "no reason was given")}`);
  // What the app shows as the task's notice. The account is the answer; without this it is still right.
  const overview = "task" in t.scope ? await t.ext.overview(t.scope).catch(() => null) : null;
  const notices = overview ? overviewLines(overview, t) : [];
  if (notices.length > 0) {
    out();
    out(c.bold("This task"));
    for (const line of notices) out(line);
  }
}

function overviewLines(o: Overview, t: Target): string[] {
  const bang = c.yellow("!");
  const restart = `agetor claude restart ${t.where}`;
  if (!o.supported) return [`${bang} the session is from an older Agetor and can't be managed: ${restart}`];
  return [
    ...o.violations.map((name) => `${c.red("!")} Claude started ${id(name)} before you approved it. Update Claude Code`),
    ...(o.strict ? [`${c.red("!")} ${STRICT[o.strict]}, so this session started without MCP servers. Then: ${restart}`] : []),
    ...(o.holdOff ? [`${bang} AGETOR_CLAUDE_EXT_HOLD is off: servers of a repository start without being approved`] : []),
    ...o.pending.map((s) => `${bang} ${id(s.name)} ${s.state === "changed" ? "changed and needs approval again" : "needs approval"}: ${suggest(t, "mcp approve", [s.name])}`),
    ...o.attention.map((s) => s.status === "needs-auth"
      ? `${bang} ${id(s.name)} needs a sign-in: ${suggest(t, "mcp login", [s.name])}`
      : `${bang} ${id(s.name)} stopped working: ${suggest(t, "mcp reconnect", [s.name])}`),
    ...(o.asks.length > 0 ? [`${bang} ${plural(o.asks.length, "request")} of MCP servers waiting: agetor claude asks ${t.where}`] : []),
    ...(o.waitingChanges > 0 ? [`${bang} ${plural(o.waitingChanges, "change")} waiting: agetor claude apply ${t.where}`] : []),
    ...(o.restart ? [`${bang} ${RESTART[o.restart]}: ${restart}`] : []),
    ...(o.quiet > 0 ? [c.dim(`  ${plural(o.quiet, "other server")} not connected`)] : []),
  ];
}

async function login(run: Run): Promise<void> {
  const code = run.args.get("--code");
  if (code !== undefined && code !== "-") throw new Error("a sign-in code is not read from arguments. Pass it on stdin: agetor claude login --code - …");
  const pasted = code === undefined ? null : await readInput(run, "the code from the sign-in page");
  const t = await run.connect();
  if (pasted !== null) {
    const result = await t.ext.accountSignInCode(t.scope, { code: pasted.trim() });
    if (run.json) emit(run, result);
  } else {
    const start = await t.ext.accountSignIn(t.scope);
    if (run.json) emit(run, start);
    else {
      const automatic = linkLines(start.automaticUrl);
      const manual = linkLines(start.manualUrl);
      out("Open this address in a browser on this computer to sign in to Claude:");
      for (const line of automatic.lines) out(line);
      out("On another device, open this one, and pass the code it shows on stdin:");
      for (const line of manual.lines) out(line);
      if (manual.ok) out(c.dim(`  agetor claude login --code - ${t.where}`));
      // Nobody can finish a sign-in whose addresses are not shown, so nothing waits for it.
      if (!automatic.ok && !manual.ok) {
        process.exitCode = 1;
        return;
      }
    }
  }
  if (run.args.has("--no-wait")) return;
  if (!run.json) out(c.dim("waiting for the sign-in… (Ctrl+C stops waiting; the sign-in stays open)"));
  // The core gives a sign-in up by itself and says so, so the wait needs no end of its own.
  for (let misses = 0; ;) {
    await sleepOf(run)(SIGN_IN_POLL_MS);
    let body: AccountResponse;
    try {
      body = await t.ext.account(t.scope);
      misses = 0;
    } catch (err) {
      if ((await isPassing(run, t, err)) && ++misses < POLL_MISSES) continue;
      throw err;
    }
    if (body.signIn === "open") continue;
    if (body.signIn === "done") {
      if (run.json) return;
      ok(`signed in to ${accountName(body)}`);
      return out(c.dim("  a session that runs keeps the old sign-in until it is restarted: agetor claude restart --task <task-id>"));
    }
    throw new Error(body.signIn === "failed" ? (body.signInError ?? "the sign-in failed. Start it again") : "this sign-in is no longer known, perhaps because Agetor was restarted. Start it again");
  }
}

async function reload(run: Run): Promise<void> {
  const t = await run.connect();
  const result = await change(run, t, (s) => t.ext.reload(s));
  report(run, t, result, "reloaded plugins, skills and MCP servers");
  if (result.errorCount > 0 && !run.json) warn(`${plural(result.errorCount, "thing")} did not load: agetor claude plugin ls ${t.where}`);
}

async function apply(run: Run): Promise<void> {
  taskOnly(run, "changes wait in a task's session");
  const later = run.args.has("--next-session");
  const t = await run.connect();
  const result = await change(run, t, (s) => t.ext.applyChanges(s, { mode: later ? "next-session" : "now" }));
  // Its note says that there was no session to apply them to.
  if (result.note && !run.json) {
    for (const line of afterLines(t, result)) out(line);
    return;
  }
  report(run, t, result, later ? "the waiting changes are taken from the next session on" : "this session has the waiting changes");
}

async function restart(run: Run): Promise<void> {
  taskOnly(run, "only a task has a session");
  const t = await run.connect();
  run.sent = true;
  const result = await t.ext.restartSession(t.scope);
  if (run.json) return emit(run, result);
  ok("the running Claude process and its background commands were ended. The conversation continues with your next message");
}

async function undo(run: Run): Promise<void> {
  const t = await run.connect();
  // An undo on a stack answers what its copy left out, as every change does.
  const result: ExtOk & CopyOutcome = await change(run, t, (s) => t.ext.undoSettings(s, { backupId: run.args.pos[0]! }));
  if (run.json) return emit(run, result);
  ok("the settings file is as it was before that change");
  for (const line of copyLines(result)) out(line);
}

async function asks(run: Run): Promise<void> {
  taskOnly(run, "only a task's session has requests");
  const t = await run.connect();
  const body = await t.ext.overview(t.scope);
  if (run.json) return emit(run, body);
  if (body.asks.length === 0) return out(c.dim("no request of an MCP server is waiting"));
  for (const a of body.asks) {
    out(`${c.bold(id(a.id))}  ${id(a.server)}`);
    if (a.message) for (const line of block(a.message)) out(line);
    if (a.url) {
      out("  open:");
      for (const line of linkLines(a.url, "    ").lines) out(line);
    }
    if (a.requestedSchema !== undefined) {
      out("  it asks for:");
      for (const line of jsonBlock(a.requestedSchema)) out(line);
    }
    const form = a.requestedSchema !== undefined;
    out(c.dim(`  ${suggest(t, "answer", form ? [a.id, "-"] : [a.id], "--accept")}${form ? "   (the fields as a JSON object on stdin)" : ""}`));
    for (const no of ["--decline", "--cancel"]) out(c.dim(`  ${suggest(t, "answer", [a.id], no)}`));
  }
}

async function answer(run: Run): Promise<void> {
  taskOnly(run, "only a task's session has requests");
  const askId = run.args.pos[0]!;
  const actions = (["accept", "decline", "cancel"] as const).filter((a) => run.args.has(`--${a}`));
  if (actions.length !== 1) throw usageError(run.key);
  const action = actions[0]!;
  let content: Record<string, unknown> | undefined;
  if (run.args.pos.length === 2) {
    needsDash(run, 1);
    if (action !== "accept") throw new Error("only --accept takes the fields of a form");
    const what = "the form's fields as a JSON object";
    content = parseJsonObject(await readInput(run, what), what);
  }
  const t = await run.connect();
  if (action === "accept" && content === undefined) {
    const form = (await t.ext.overview(t.scope)).asks.find((a) => a.id === askId)?.requestedSchema !== undefined;
    if (form) throw new Error(`this request is a form: pass its fields as a JSON object on stdin, with '${suggest(t, "answer", [askId, "-"], "--accept")}'`);
  }
  run.sent = true;
  const result = await t.ext.answerAsk(t.scope, askId, { action, ...(content ? { content } : {}) });
  if (run.json) return emit(run, result);
  ok(`answered: ${action}`);
}

/* ── Dispatch ───────────────────────────────────────────────────────────── */

interface Verb {
  run: (run: Run) => Promise<void>;
  min?: number;
  max?: number;
  flags?: string[];
  values?: string[];
  lists?: string[];
}

const SCOPE = ["--scope"];

const VERBS: Record<string, Verb> = {
  "mcp ls": { run: mcpLs },
  "mcp add": { run: mcpAdd, flags: ["--client-secret"], values: [...SCOPE, "--line"] },
  "mcp add-json": { run: mcpAddJson, min: 1, max: 2, flags: ["--client-secret"], values: SCOPE },
  "mcp edit": { run: mcpEdit, min: 2, flags: ["--client-secret", "--own"], values: SCOPE },
  "mcp rm": { run: mcpRm, min: 1, flags: ["--own"], values: SCOPE },
  "mcp on": { run: mcpSwitch(true), min: 1 },
  "mcp off": { run: mcpSwitch(false), min: 1 },
  "mcp reconnect": { run: mcpReconnect, min: 1 },
  "mcp login": { run: mcpLogin, min: 1, flags: ["--cancel", "--no-wait"], values: ["--callback"] },
  "mcp logout": { run: mcpLogout, min: 1 },
  "mcp approve": { run: mcpApprove, min: 1, values: ["--folder"] },
  "mcp reject": { run: mcpReject, min: 1, values: ["--folder"] },
  "mcp connector-add": { run: mcpConnectorAdd, min: 2 },
  "mcp census": { run: mcpCensus, flags: ["--check", "--clear"], values: ["--hide", "--for"] },
  "plugin ls": { run: pluginLs },
  "plugin install": { run: pluginInstall, min: 1, values: SCOPE },
  "plugin update": { run: pluginUpdate, min: 1, values: SCOPE },
  "plugin enable": { run: pluginAct("enablePlugin", "switched on"), min: 1, values: SCOPE },
  "plugin disable": { run: pluginAct("disablePlugin", "switched off"), min: 1, values: SCOPE },
  "plugin uninstall": { run: pluginAct("uninstallPlugin", "uninstalled"), min: 1, values: SCOPE },
  "plugin options": { run: pluginOptions, min: 1, max: 2, lists: ["--clear"] },
  "plugin details": { run: pluginDetails, min: 1 },
  "marketplace ls": { run: marketplaceLs },
  "marketplace add": { run: marketplaceAdd, min: 1, values: SCOPE },
  "marketplace rm": { run: marketplaceRm, min: 1 },
  "marketplace update": { run: marketplaceUpdate, min: 1 },
  "skills ls": { run: skillsLs },
  "skills reload": { run: skillsReload },
  "skills set": { run: skillsSet, min: 2, values: SCOPE },
  "skills create": { run: skillsCreate, min: 2, values: [...SCOPE, "--description"] },
  "skills import": { run: skillsImport, min: 1, flags: ["--show-text"], values: SCOPE, lists: ["--only"] },
  "permissions ls": { run: permissionsLs },
  "permissions add": { run: permissionsAdd, min: 2, values: SCOPE },
  "permissions rm": { run: permissionsRm, min: 2, flags: ["--own"], values: SCOPE },
  "permissions add-dir": { run: permissionsAddDir, min: 1, values: SCOPE },
  "permissions rm-dir": { run: permissionsRmDir, min: 1, flags: ["--own"], values: SCOPE },
  "hooks ls": { run: hooksLs },
  "hooks add": { run: hooksAdd, min: 1, values: SCOPE },
  "hooks edit": { run: hooksEdit, min: 2 },
  "hooks rm": { run: hooksRm, min: 1 },
  status: { run: status },
  login: { run: login, flags: ["--no-wait"], values: ["--code"] },
  reload: { run: reload },
  apply: { run: apply, flags: ["--next-session"] },
  restart: { run: restart },
  undo: { run: undo, min: 1 },
  asks: { run: asks },
  answer: { run: answer, min: 1, max: 2, flags: ["--accept", "--decline", "--cancel"] },
};

/** Every verb, as its `USAGE` key without the leading `claude `. */
export const CLAUDE_EXT_VERBS: readonly string[] = Object.keys(VERBS);

const AREAS = new Set(CLAUDE_EXT_VERBS.flatMap((v) => (v.includes(" ") ? [v.slice(0, v.indexOf(" "))] : [])));

export async function cmdClaudeExt(args: string[], flags: Flags, client?: AgetorClient, deps: ClaudeExtDeps = {}): Promise<void> {
  const [first = "", second = ""] = args;
  const area = AREAS.has(first);
  const name = area ? `${first} ${second}` : first;
  const verb = Object.hasOwn(VERBS, name) ? VERBS[name]! : undefined;
  if (!verb) throw usageError(area ? `claude ${first}` : "claude");
  const key = `claude ${name}`;
  const rest = args.slice(area ? 2 : 1);

  // Before the arguments are read: the ordinary refusal of an unknown flag would not say what to do instead.
  // After `--` come names, and a server may be called `-e`.
  const flagsEnd = rest.indexOf("--");
  if (name.startsWith("mcp ") && rest.slice(0, flagsEnd < 0 ? undefined : flagsEnd).some((a) => SECRET_FLAG.test(a) && !(a === "--client-secret" && verb.flags?.includes(a)))) {
    throw new Error(`a header, an environment value or a secret is not read from arguments, where every program on this computer could see it: ${ADD_LINE_FORM}`);
  }

  let target: Target | null = null;
  const run: Run = {
    key,
    args: parseArgs(key, rest, verb),
    json: flags.json,
    deps,
    stdinUsed: false,
    sent: false,
    printed: false,
    // A client the caller gave comes from where this command cannot know: its credentials are not read again.
    renew: deps.renew ?? (client ? null : () => getClientIfRunning(flags)),
    async connect() {
      const api = client ?? (await getClient(flags));
      const labels = new Map<string, Promise<string>>();
      const label = (harnessId: string): Promise<string> => {
        const known = labels.get(harnessId) ?? api.getHarness(harnessId).then((h) => h.label || harnessId, () => harnessId);
        labels.set(harnessId, known);
        return known;
      };
      const taskRef = run.args.get("--task");
      if (taskRef !== undefined) {
        const task = await resolveTask(api, taskRef);
        target = { ext: api.claudeExt, scope: { task: task.id }, where: `--task ${task.id.slice(0, 8)}`, harnessId: task.agent, label };
      } else {
        const harness = run.args.get("--harness")!;
        target = { ext: api.claudeExt, scope: { harness }, where: option("--harness", harness), harnessId: harness, label };
      }
      return target;
    },
  };
  try {
    await verb.run(run);
  } catch (err) {
    explain(run, err, target);
  }
}
