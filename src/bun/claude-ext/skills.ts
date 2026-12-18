/**
 * The Skills tab of the Claude extensions manager (docs/plans/claude-mcp-plugins-parity.md §3.10, §3.13): list, switch, reload,
 * create, and import from a folder or a Git address.
 *
 * An import is shown before it is made. The preview copies the files into a folder of Agetor's own and lists them from there with
 * a hash of each; the import writes exactly those bytes, so nothing that changes meanwhile, at the source or in the copy, is
 * installed unseen. Skills come from anywhere and can hold programs, so nothing here runs or follows any of it: the source folder
 * is read by a child process (disclaimed while the switch is on, docs/architecture/security.md), git runs without hooks,
 * submodules or prompts, and a symbolic link in a skill is refused.
 */

import { createHash, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, readdirSync } from "node:fs";
import type { Dirent } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readlink, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  ExtContext,
  ExtSettingsResult,
  StackReplacement,
  SkillCreateRequest,
  SkillCreateResponse,
  SkillImportCandidate,
  SkillImportFile,
  SkillImportPreview,
  SkillImportPreviewRequest,
  SkillImportRequest,
  SkillImportResponse,
  SkillRow,
  SkillScope,
  SkillsOpResult,
  SkillsReloadResponse,
  SkillsResponse,
  SkillState,
  SkillStateRequest,
} from "../../shared/claude-ext.ts";
import { cutTo, stripControls } from "../../shared/terminal-text.ts";
import type { Harness } from "../../shared/types.ts";
import { readCapped } from "../caller-fs.ts";
import { pickCloneDisplayLine, sanitizeCloneStderr } from "../clone.ts";
import { listClaudeProjectEntries, type ClaudeProjectEntry, type listAgentCapabilities } from "../commands.ts";
import { childEnv, coreSpawn } from "../core-spawn.ts";
import { claudeConfigDirFor } from "../harness-config-root.ts";
import { ensurePlainDirUnder } from "../harness-file-transfer.ts";
import { endOwnChild, killOwnChild, readProcIdRetry } from "../host/process-tree.ts";
import { isPlainDirBelow, READ_NOFOLLOW, readTextNoFollow } from "../no-follow.ts";
import { IS_WINDOWS } from "../platform.ts";
import { copyTreeIntoTaskDir } from "../task-dir-fs.ts";
import { byPrecedence, isObject, makeSettingsTab, member, PRECEDENCE, type SettingsFileRead, type SettingsPlace, type SettingsTabDeps } from "./rules.ts";
import { assertReplacements, copyNote } from "./account-write.ts";
import { amendBackup, type SettingsBackupLink } from "./settings-files.ts";
import {
  ExtError, type AccountWrite, type CliFolders, type CopyOutcome, type ExtScope, type ExtSession, type ExtSessions, type SettingsEditOp,
  type SettingsTarget,
} from "./types.ts";

export interface SkillsDeps extends SettingsTabDeps {
  sessions: Pick<ExtSessions, "get" | "live" | "turnOpen">;
  accountWrite: AccountWrite;
  /** `commands.ts`. It reads a project's tree in a disclaimed child, so no folder of a task is walked here. */
  listCapabilities: typeof listAgentCapabilities;
  /** Tests only: where each project skill and command of a session is (`listClaudeProjectEntries`, the same reader as the picker's). */
  projectEntries?: typeof listClaudeProjectEntries;
  /** Where previews are kept, and the originals of settings changes (`settings-edit.ts`). */
  dataDir: string;
  /** Keeps a task's folder from being removed while a skill is copied into it (`CliFolders.during`). */
  during: CliFolders["during"];
  /** Tests only. */
  amendBackup?: typeof amendBackup;
  now?: () => number;
  previewTtlMs?: number;
  gitTimeoutMs?: number;
  cloneMaxBytes?: number;
}

export interface Skills {
  list(scope: ExtScope): Promise<SkillsResponse>;
  reload(scope: ExtScope): Promise<SkillsReloadResponse>;
  setState(scope: ExtScope, name: string, body: SkillStateRequest): Promise<ExtSettingsResult>;
  create(scope: ExtScope, body: SkillCreateRequest): Promise<SkillCreateResponse>;
  /** Can take as long as a clone. A `path` must have passed the route's path gate. */
  previewImport(scope: ExtScope, body: SkillImportPreviewRequest): Promise<SkillImportPreview>;
  importPreviewed(scope: ExtScope, body: SkillImportRequest): Promise<SkillImportResponse>;
}

const PREVIEW_TTL_MS = 10 * 60_000;
/** One per window or command line: a scope's next preview replaces its last one, and the oldest goes when there are more. */
const PREVIEWS_KEPT = 4;
const IMPORT_MAX_FILES = 1_000;
const IMPORT_MAX_BYTES = 32 * 1024 * 1024;
/** What is read from a folder before the skills in it are known. */
const SOURCE_MAX_BYTES = 2 * IMPORT_MAX_BYTES;
/** A cloned repository is searched for skills up to here. */
const SEARCH_MAX_ENTRIES = 50_000;
const SKILL_MD_MAX_BYTES = 1024 * 1024;
/** The folder an install of skills works in, beside the skills (`installForAccount`). */
const INSTALL_FOLDER = /^\.agetor-tmp-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** Past this age no install is still at work in it. */
const INSTALL_FOLDER_STALE_MS = 60 * 60_000;
const GIT_TIMEOUT_MS = 120_000;
const TAR_TIMEOUT_MS = 30_000;
/** How long the output of a child that has exited is waited for: ssh can leave a connection open behind it. */
const DRAIN_MS = 2_000;
/** How often a clone's folder is measured, at the least. */
const WATCH_MS = 250;

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** Claude keeps these for the skills it syncs from the claude.ai account: a folder of either name is never loaded as a skill. */
const RESERVED_NAMES: ReadonlySet<string> = new Set(["synced", "anthropic-skills"]);
const isReserved = (name: string): boolean => RESERVED_NAMES.has(name.toLowerCase());
const RESERVED_REASON = "Claude Code keeps the names synced and anthropic-skills for itself, so it would never load a skill of this name";
/** What a clone may take on disk; it is stopped as soon as it holds more. */
const CLONE_MAX_BYTES = 1024 * 1024 * 1024;
/** The SKILL.md shown in a preview; a longer one is cut with a line that says so. */
const TEXT_MAX_CHARS = 64 * 1024;
/** Keys Agetor does not know, listed one by one up to here. */
const UNKNOWN_LISTED = 20;
const KEY_MAX_CHARS = 1_024;
const TURNS_ON_VALUE_MAX = 300;
const COMMANDS_LISTED = 10;
const SKIPPED_LISTED = 100;
const DESCRIPTION_MAX_CHARS = 1_024;
const BODY_MAX_CHARS = 256 * 1024;
const SKILLS_IN_PROJECT = [".claude", "skills"] as const;
const STATES: readonly SkillState[] = ["on", "off", "user-invocable-only", "name-only"];

const invalid = (message: string): ExtError => new ExtError("invalid", message);
const errnoCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code;

/* ── SKILL.md ───────────────────────────────────────────────────────────── */

/** On a disk that ignores case, Claude opens any spelling. */
const isSkillFile = (name: string): boolean => name.toLowerCase() === "skill.md";

/**
 * The texts that can be a skill's header. Claude ends it at the first `---` after the opening line, even inside a line; the
 * strict reading ends it at a line of its own. A key is in force if either reading has it, so both are looked at.
 */
function headerCuts(text: string): string[] {
  const cuts: string[] = [];
  const open = /^---\s*\n/.exec(text);
  if (!open) return cuts;
  const end = text.indexOf("---", open[0].length);
  if (end >= 0) cuts.push(text.slice(open[0].length, end));
  const strict = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (strict && strict[1]!.trimEnd() !== cuts[0]?.trimEnd()) cuts.push(strict[1]!);
  return cuts;
}

/** The keys YAML reads, of every document; null when it cannot read the text. Kept in a Map: a key can be `__proto__`. */
function parseYaml(text: string): Map<string, unknown> | null {
  let value: unknown;
  try {
    value = Bun.YAML.parse(text);
  } catch {
    return null;
  }
  const fields = new Map<string, unknown>();
  for (const doc of Array.isArray(value) ? value : [value]) {
    if (isObject(doc)) for (const [key, v] of Object.entries(doc)) if (!fields.has(key)) fields.set(key, v);
  }
  return fields;
}

/** Claude's second try at a header YAML refused: a value with a character YAML gives a meaning to is quoted. */
function quoteValues(text: string): string {
  return text.replace(/\r\n?/g, "\n").split("\n").map((line) => {
    const m = /^([a-zA-Z_-]+):\s+(\S.*)$/.exec(line);
    if (!m || /^(["']).*\1$/.test(m[2]!) || !/[{}[\]*&#!|>%@`]|: /.test(m[2]!)) return line;
    return `${m[1]}: "${m[2]!.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }).join("\n");
}

/** The header as YAML reads it, as Claude would: first as written, then with its values quoted. */
function readHeaderFields(cut: string): Map<string, unknown> | null {
  return parseYaml(cut) ?? parseYaml(quoteValues(cut));
}

/** The key a line of the header starts at its left edge, unquoted, and what follows its colon; null for any other line. */
function lineKey(line: string): { key: string; rest: string } | null {
  // No key Claude reads is that long, and a line of a megabyte is not matched again and again.
  const m = /^(?:\?[ \t]+)?("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#:{}[\]\-?<][^:#]*?|-[^\s#:][^:#]*?)[ \t]*:(?:[ \t]|$)/.exec(line.slice(0, KEY_MAX_CHARS));
  if (!m) return null;
  const raw = m[1]!;
  const rest = line.slice(m[0].length);
  if (raw.startsWith('"')) {
    try {
      return { key: String(JSON.parse(raw)), rest };
    } catch {
      return { key: raw.slice(1, -1), rest };
    }
  }
  return { key: raw.startsWith("'") ? raw.slice(1, -1).replaceAll("''", "'") : raw.trim(), rest };
}

/** Every key at the left edge of the header with the text written for it, a repeated key with all of its texts. */
function headerLines(cut: string): Map<string, string> {
  const out = new Map<string, string>();
  const lines = cut.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const found = lineKey(lines[i]!);
    if (found === null) continue;
    const { key } = found;
    const value = [found.rest];
    // What belongs to the key: lines indented below it, blank ones, and a list YAML lets start at the key's own edge.
    while (i + 1 < lines.length && /^(?:[ \t]|-(?:[ \t]|$)|$)/.test(lines[i + 1]!)) value.push(lines[++i]!);
    const before = out.get(key);
    out.set(key, before === undefined ? value.join("\n") : `${before}\n${value.join("\n")}`);
  }
  return out;
}

/** At most `max` characters of a value YAML read, without walking all of one that repeats itself through anchors. */
function briefValue(value: unknown, max: number): string {
  let out = "";
  const walk = (v: unknown, depth: number): void => {
    if (out.length > max) return;
    if (depth > 20) {
      out += "…";
    } else if (Array.isArray(v)) {
      out += "[";
      v.forEach((item, i) => {
        if (i > 0) out += ", ";
        walk(item, depth + 1);
      });
      out += "]";
    } else if (isObject(v)) {
      out += "{";
      Object.entries(v).forEach(([key, item], i) => {
        out += `${i > 0 ? ", " : ""}${key}: `;
        walk(item, depth + 1);
      });
      out += "}";
    } else {
      out += String(v);
    }
  };
  walk(value, 0);
  return out;
}

/** Keys that only describe a skill or say when it is offered. */
const PLAIN_KEYS = new Set([
  "name", "description", "whentouse", "argumenthint", "arguments", "disablemodelinvocation", "userinvocable", "paths", "metadata",
  "version", "license", "compatibility",
]);
/** What each key Claude reads does beyond instructions. */
const KEY_SAYS: Record<string, string> = {
  hooks: "Adds hooks, commands that run by themselves while the skill is in use",
  allowedtools: "Lets Claude use these tools without asking you while the skill is in use",
  disallowedtools: "Takes these tools away from Claude while the skill is in use",
  model: "Switches Claude to this model while the skill is in use",
  effort: "Sets how much effort Claude spends while the skill is in use",
  context: "Sets where the skill runs; fork runs it as a separate agent",
  agent: "Runs the skill as this agent",
  shell: "Runs the skill's commands in this shell",
  permissionmode: "Changes when Claude asks you before it acts while the skill is in use",
};
/** Claude's spellings vary (`allowed-tools`, `disallowedTools`): a key is known by its letters. */
const keyId = (key: string): string => key.toLowerCase().replace(/[-_\s]/g, "");

/** Commands Claude runs when it loads the skill's text: `` !`cmd` `` after a space or at the start, and blocks fenced with ```` ```! ````. */
function commandsIn(text: string): string[] {
  const found: string[] = [];
  for (let at = text.indexOf("!`"); at >= 0; at = text.indexOf("!`", at + 1)) {
    if (at > 0 && !/\s/.test(text[at - 1]!)) continue;
    const end = text.indexOf("`", at + 2);
    if (end < 0) break;
    if (end > at + 2) found.push(text.slice(at + 2, end));
  }
  for (let at = text.indexOf("```!"); at >= 0; at = text.indexOf("```!", at + 4)) {
    const end = text.indexOf("```", at + 4);
    if (end < 0) break;
    found.push(text.slice(at + 4, end));
    at = end - 1;
  }
  return found.map((c) => oneLine(c, TURNS_ON_VALUE_MAX)).filter((c) => c !== "");
}

/**
 * What a SKILL.md switches on beyond instructions, one sentence each: what its header sets that runs something or grants a
 * permission, a key Agetor does not know, and the commands its text runs. Empty for a skill that is only text.
 */
export function skillTurnsOn(file: string): string[] {
  const text = file.replace(/^\uFEFF/, "");
  const out: string[] = [];
  const cuts = headerCuts(text);
  if (cuts.length > 0) {
    const keys = new Map<string, { key: string; value: string }>();
    let named = new Set<string>();
    const note = (key: string, value: string) => {
      const id = keyId(key);
      // A key the other reading of the header already named is the same key.
      if (key === "<<" || PLAIN_KEYS.has(id) || named.has(id)) return;
      const before = keys.get(id);
      keys.set(id, { key: before?.key ?? key, value: before ? `${before.value} ${value}` : value });
    };
    let read = false;
    for (const cut of cuts) {
      named = new Set(keys.keys());
      // As written, a repeated key, a comment or a tab can make YAML keep less than the lines say: both are named.
      const lines = headerLines(cut);
      for (const [key, value] of lines) note(key, value);
      const fields = readHeaderFields(cut);
      if (fields === null) continue;
      read = true;
      for (const [key, value] of fields) if (!lines.has(key)) note(key, briefValue(value, TURNS_ON_VALUE_MAX));
    }
    if (!read) out.push("Agetor could not read its header, so what the header turns on may not all be listed here.");
    let unknown = 0;
    for (const [id, { key, value }] of keys) {
      const known = Object.hasOwn(KEY_SAYS, id);
      if (!known && ++unknown > UNKNOWN_LISTED) continue;
      const shown = oneLine(value, TURNS_ON_VALUE_MAX);
      const says = known ? KEY_SAYS[id] : `Its header also sets ${oneLine(key, 100)}, which Agetor does not know`;
      out.push(shown === "" ? `${says}.` : `${says}: ${shown}`);
    }
    if (unknown > UNKNOWN_LISTED) out.push(`And ${unknown - UNKNOWN_LISTED} more keys Agetor does not know.`);
  }
  const commands = commandsIn(text);
  for (const command of commands.slice(0, COMMANDS_LISTED)) out.push(`Runs this command on your computer each time the skill is used: ${command}`);
  if (commands.length > COMMANDS_LISTED) out.push(`And ${commands.length - COMMANDS_LISTED} more commands like these.`);
  const plain = text.replace(/\r\n?/g, "\n");
  if (/[^\t\n\x20-\x7e]/.test(plain) && stripControls(plain, true) !== plain) out.push("Its text holds characters that are not shown, which can hide part of what it says.");
  return out;
}

/** The whole SKILL.md for the preview, cut where it is longer than a person reads, with a line that says so. */
function shownText(file: string): string {
  if (file.length <= TEXT_MAX_CHARS) return file;
  return `${cutTo(file, TEXT_MAX_CHARS)}\n\n[Cut here: the file has ${file.length} characters. All of it is installed.]`;
}

/** `name` and `description` of the file's header; without one, the first line of text describes the skill. */
export function readSkillHeader(text: string): { name: string; description: string } {
  const body = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const header = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(body);
  const lines = header?.[1]!.split("\n") ?? [];
  // As Claude reads it where YAML can; the lines below are for a header YAML refuses.
  const fields = header ? readHeaderFields(header[1]!) : null;
  const field = (key: string): string => {
    const parsed = fields?.get(key);
    if (typeof parsed === "string" || typeof parsed === "number" || typeof parsed === "boolean") return String(parsed);
    const at = lines.findIndex((l) => l.startsWith(`${key}:`));
    if (at < 0) return "";
    const first = lines[at]!.slice(key.length + 1).trim();
    const more: string[] = [];
    for (const line of lines.slice(at + 1)) {
      if (line.trim() !== "" && !/^[ \t]/.test(line)) break;
      more.push(line.trim());
    }
    // `>` and `|`, with or without their marks, start a block: the text is in the lines below.
    return unquote([/^[>|][+-]?\d?[+-]?$/.test(first) ? "" : first, ...more].filter(Boolean).join(" "));
  };
  const firstLine = () => body.slice(header?.[0].length ?? 0).split("\n").map((l) => l.trim()).find((l) => l !== "" && !l.startsWith("#")) ?? "";
  return { name: oneLine(field("name"), 200), description: oneLine(field("description") || firstLine(), DESCRIPTION_MAX_CHARS) };
}

function unquote(value: string): string {
  if (/^".*"$/.test(value)) {
    try {
      return String(JSON.parse(value));
    } catch {
      return value.slice(1, -1);
    }
  }
  return /^'.*'$/.test(value) ? value.slice(1, -1).replaceAll("''", "'") : value;
}

const oneLine = (text: string, max: number): string => cutTo(stripControls(text.replace(/\s+/g, " "), false).trim(), max);

/** Plain where YAML reads it back as the same text; a JSON string is a valid quoted one. */
const yamlText = (text: string): string => (/^[A-Za-z][^:#"'\\]*$/.test(text) && !/^(?:true|false|null|yes|no|on|off|y|n)$/i.test(text) ? text : JSON.stringify(text));

/** The name a skill's folder is installed under; null when nothing of the text can be one. */
function folderName(text: string): string | null {
  const name = text.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+/, "").slice(0, 64).replace(/-+$/, "");
  return NAME.test(name) ? name : null;
}

/* ── Git addresses ──────────────────────────────────────────────────────── */

const ADDRESS_HINT = "Use an https:// address, or an SSH one like git@host:owner/repository.git";

/**
 * The address, or `ExtError`: only https and SSH, which run no program of the address's choosing. One that carries a user name or
 * password is refused, because the address is shown, kept in the preview and visible in the process list. `git`, the user every
 * Git host shares, is not a name in that sense. The message never repeats the address.
 */
export function checkGitAddress(raw: unknown): string {
  const address = typeof raw === "string" ? raw.trim() : "";
  if (address === "") throw invalid("The Git address is missing");
  if (address.length > 2_048 || address.startsWith("-") || /[\s\\\u0000-\u001f\u007f]/.test(address)) throw invalid(`That is not a Git address. ${ADDRESS_HINT}`);
  const credentials = () => invalid("This address carries a user name or password. Remove it: git uses the sign-in or key you have set up for that host");

  if (/^(?:https|ssh):\/\//i.test(address)) {
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      throw invalid(`That is not a Git address. ${ADDRESS_HINT}`);
    }
    if (url.password !== "" || (url.username !== "" && !(url.protocol === "ssh:" && url.username === "git"))) throw credentials();
    // A query is where a token would be, and git has no use for either.
    if (url.search !== "" || url.hash !== "") throw invalid("Remove what follows ? or # from the Git address");
    if (/^(?:$|[-%])/.test(url.hostname) || /^\/*$/.test(url.pathname) || url.pathname.startsWith("/-")) {
      throw invalid(`That is not the address of a repository. ${ADDRESS_HINT}`);
    }
    return address;
  }
  if (address.includes("://") || address.includes("::")) throw invalid(`Agetor only copies from https and SSH addresses. ${ADDRESS_HINT}`);
  const scp = /^(?:([^@/]*)@)?([A-Za-z0-9][A-Za-z0-9._-]*):([^-/][^@]*|\/[^/-][^@]*)$/.exec(address);
  if (!scp) throw invalid(`That is not a Git address. ${ADDRESS_HINT}`);
  if (scp[1] !== undefined && scp[1] !== "git") throw credentials();
  return address;
}

const lastPart = (address: string): string => address.replace(/\/+$/, "").replace(/\.git$/i, "").split(/[/:]/).pop() ?? "";

/* ── Children ───────────────────────────────────────────────────────────── */

interface Ran {
  ok: boolean;
  stdout: Uint8Array;
  stderr: string;
  /** `on-disk`: what it wrote below `watch.folder` grew past `watch.maxBytes`. */
  stopped: "timeout" | "too-large" | "on-disk" | null;
}

/** The bytes of the files below `folder`, as far as `stop` lets the count go; null once it has gone past `stop`. */
async function sizeBelow(folder: string, stop: number): Promise<number | null> {
  let total = 0;
  const queue = [folder];
  for (let dir = queue.shift(); dir !== undefined; dir = queue.shift()) {
    // A folder git removes while it is counted is simply not there any more.
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const at = path.join(dir, e.name);
      if (e.isDirectory()) queue.push(at);
      else total += (await lstat(at).catch(() => null))?.size ?? 0;
      if (total > stop) return null;
    }
  }
  return total;
}

interface RunOptions {
  env?: Record<string, string | undefined>;
  stdin?: Uint8Array;
  maxStdout: number;
  timeoutMs: number;
  /** A folder the child writes to, measured while it runs: it is stopped when the folder holds more than `maxBytes`. */
  watch?: { folder: string; maxBytes: number };
}

/** One child to its end, bounded in time, output and what it writes. It is stopped with whatever it started. */
async function run(argv: string[], o: RunOptions): Promise<Ran> {
  let proc: ReturnType<typeof coreSpawn>;
  try {
    proc = coreSpawn(argv, { env: childEnv({ LC_ALL: "C", ...o.env }), stdin: o.stdin ?? "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (e) {
    return { ok: false, stdout: new Uint8Array(0), stderr: e instanceof Error ? e.message : String(e), stopped: null };
  }
  const enough = new AbortController();
  let stopped: Ran["stopped"] = null;
  const out = readCapped(proc.stdout as ReadableStream<Uint8Array>, o.maxStdout, enough.signal).then((read) => {
    if (read.truncated) {
      stopped = "too-large";
      killOwnChild(proc);
    }
    return read.bytes;
  });
  const errors = readCapped(proc.stderr as ReadableStream<Uint8Array>, 256 * 1024, enough.signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), o.timeoutMs);
  });
  let exited = false;
  const full = o.watch ? watchSize(o.watch, () => exited) : new Promise<never>(() => {});
  try {
    const first = await Promise.race([proc.exited, late, full]);
    exited = true;
    if (first === "late" || first === "full") {
      stopped = first === "late" ? "timeout" : "on-disk";
      // Read now and not at the start: while the child runs its pid is its own.
      const id = await readProcIdRetry(proc.pid);
      if (id === null || id === "lookup-failed") killOwnChild(proc);
      else await endOwnChild(proc, id);
    }
    clearTimeout(timer);
    timer = setTimeout(() => enough.abort(), DRAIN_MS);
    const [stdout, { bytes }] = await Promise.all([out, errors]);
    return { ok: stopped === null && proc.exitCode === 0, stdout, stderr: new TextDecoder().decode(bytes), stopped };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolves "full" once `watch.folder` holds more than `watch.maxBytes`; never while it does not, and not after `done()`. A count
 * waits after itself four times as long as it took, so a large folder is not counted without end.
 */
function watchSize(watch: { folder: string; maxBytes: number }, done: () => boolean): Promise<"full"> {
  return new Promise((resolve) => {
    const tick = async () => {
      if (done()) return;
      const started = performance.now();
      const size = await sizeBelow(watch.folder, watch.maxBytes);
      if (done()) return;
      if (size === null) resolve("full");
      else setTimeout(() => void tick(), Math.max(WATCH_MS, 4 * (performance.now() - started))).unref?.();
    };
    setTimeout(() => void tick(), WATCH_MS).unref?.();
  });
}

const TAR = IS_WINDOWS ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "/usr/bin/tar";
/** Without it macOS's tar packs every attribute of a file as one more file. */
const TAR_ENV = { COPYFILE_DISABLE: "1" };

const LIMITS = `${IMPORT_MAX_FILES} files, ${IMPORT_MAX_BYTES / 1024 / 1024} MB`;
const tooBig = (hint = "Choose the folder of one skill."): ExtError => invalid(`That is more than Agetor imports at once (${LIMITS}). ${hint}`);
/** One skill holds more than an import takes. */
class TooBig extends Error {}
/** One skill cannot be taken, for `reason`: it is left out of the preview, and the others can still be imported. */
class LeftOut extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}
const SKILL_TOO_BIG = `This skill is more than Agetor imports at once (${LIMITS})`;
const NO_ROOM = `The skills before it already fill what Agetor imports at once (${LIMITS}). Import this one on its own`;

/** Copies a folder of the user's into `to`. Links are copied as links, to be found and refused there. */
async function takeFolder(folder: string, to: string): Promise<void> {
  const unreadable = (why: string) => invalid(`Agetor could not read all of ${folder}, so nothing was taken from it${why ? `: ${why}` : ""}`);
  const packed = await run([TAR, "--exclude", ".git", "--exclude", "._*", "-cf", "-", "-C", folder, "."], { env: TAR_ENV, maxStdout: SOURCE_MAX_BYTES, timeoutMs: TAR_TIMEOUT_MS });
  if (packed.stopped === "too-large") throw tooBig();
  if (packed.stopped === "timeout") throw unreadable("it took too long. A macOS permission prompt may be waiting");
  if (!packed.ok) throw unreadable(firstLine(packed.stderr));
  const unpacked = await run([TAR, "-xf", "-", "-C", to], { env: TAR_ENV, stdin: packed.stdout, maxStdout: 1024, timeoutMs: TAR_TIMEOUT_MS });
  if (!unpacked.ok) throw unreadable(firstLine(unpacked.stderr));
}

const firstLine = (text: string): string => oneLine(text.split("\n").find((l) => l.trim() !== "") ?? "", 300);

/** These would point git at another repository, or make it copy files of the user's into the clone. */
const GIT_REPOSITORY_ENV = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE", "GIT_TEMPLATE_DIR", "GIT_PREFIX",
] as const;

/**
 * Clones the newest commit into `to`, with the user's own sign-in (credential helper, SSH key) and with nothing that asks: no
 * terminal prompt, no askpass window, no SSH question. No hook, template, submodule or protocol but the two the address may have.
 */
async function takeRepository(address: string, to: string, limits: { timeoutMs: number; maxBytes: number }): Promise<void> {
  const { timeoutMs, maxBytes } = limits;
  const env: Record<string, string | undefined> = {
    ...Object.fromEntries(GIT_REPOSITORY_ENV.map((key) => [key, undefined])),
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS_REQUIRE: "never",
    GIT_ALLOW_PROTOCOL: "https:ssh",
    // Git LFS would fetch every large file the repository points at, from another server, past the size watch.
    GIT_LFS_SKIP_SMUDGE: "1",
  };
  if (!process.env.GIT_SSH_COMMAND && !address.toLowerCase().startsWith("https:")) {
    // Both scopes by name: Agetor's own working folder can be a repository whose settings say nothing about this one.
    const own = await Promise.all(["--global", "--system"].map((s) => run(["git", "config", s, "--get", "core.sshCommand"], { env, maxStdout: 4096, timeoutMs: 5_000 })));
    if (!own.some((r) => r.ok && r.stdout.length > 0)) env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
  }
  const cloned = await run(
    [
      "git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
      "-c", "filter.lfs.smudge=", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false",
      "clone", "--quiet", "--depth", "1", "--single-branch", "--no-tags", "--no-recurse-submodules", "--template=", "--", address, to,
    ],
    { env, maxStdout: 64 * 1024, timeoutMs, watch: { folder: to, maxBytes } },
  );
  const tooLarge = () => invalid(`The repository is larger than ${sizeText(maxBytes)}, more than Agetor copies, so it was stopped and nothing was taken from it`);
  if (cloned.stopped === "on-disk") throw tooLarge();
  if (cloned.stopped === "timeout") throw invalid(`The repository did not arrive within ${Math.round(timeoutMs / 1000)} seconds, so nothing was taken from it`);
  if (!cloned.ok) throw invalid(`Git could not copy the repository: ${oneLine(pickCloneDisplayLine(sanitizeCloneStderr(cloned.stderr)), 300) || "it gave no reason"}`);
  // A clone that ended between two counts.
  if ((await sizeBelow(to, maxBytes)) === null) throw tooLarge();
}

const sizeText = (bytes: number): string =>
  bytes >= 1024 ** 3 ? `${Math.round((bytes / 1024 ** 3) * 10) / 10} GB` : bytes >= 1024 ** 2 ? `${Math.round((bytes / 1024 ** 2) * 10) / 10} MB` : `${Math.round(bytes / 1024)} KB`;

/* ── What an import holds ───────────────────────────────────────────────── */

/** Never part of a skill: git's own folder, and the files macOS leaves behind. */
const isLeftOut = (name: string): boolean => name === ".git" || name === ".DS_Store" || name.startsWith("._");

/**
 * By the end of the name: scripts, which a system can run with no `#!` line (Windows by its file types, macOS by the app the
 * name opens), and what Windows, macOS or Linux runs, installs, loads or follows when it is opened.
 */
const SCRIPT_NAME = new RegExp(`\\.(?:${[
  // Scripts.
  "sh", "bash", "zsh", "fish", "ksh", "csh", "tcsh", "dash", "command", "tool", "py", "pyw", "pyc", "pyo", "pyz", "pyzw", "rb", "rbw",
  "pl", "pm", "php", "phar", "lua", "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "awk", "tcl", "r", "applescript", "scpt", "scptd",
  // Windows: programs, installers, scripts it runs itself, and files that open or point to one.
  "exe", "com", "bat", "cmd", "ps1", "psm1", "psd1", "ps1xml", "psc1", "msi", "msp", "mst", "msix", "msixbundle", "appx", "appxbundle",
  "appinstaller", "scr", "pif", "cpl", "vb", "vbs", "vbe", "jse", "ws", "wsf", "wsh", "wsc", "sct", "hta", "lnk", "url", "scf", "reg", "inf",
  "chm", "msc", "dll", "ocx", "sys", "drv", "gadget", "application", "appref-ms", "xbap", "settingcontent-ms", "diagcab", "library-ms",
  "search-ms", "shb", "shs", "mde", "ade", "adp", "jar", "jnlp",
  // Office files with macros, and add-ins.
  "docm", "dotm", "xlsm", "xltm", "xlam", "xla", "xll", "pptm", "potm", "ppam",
  // macOS.
  "pkg", "mpkg", "dmg", "app", "dylib", "bundle", "plugin", "kext", "prefpane", "saver", "osax", "terminal", "workflow", "action",
  "webloc", "inetloc", "fileloc",
  // Linux.
  "so", "desktop", "run", "bin", "appimage", "deb", "rpm", "snap", "flatpakref",
].join("|")})$`, "i");

/** What a file starts with when a system runs it whatever its name: a `#!` line, or a program for Windows, Linux, macOS or WebAssembly. */
function startsAsProgram(data: Uint8Array): boolean {
  const at = (i: number, ...bytes: number[]) => bytes.every((b, k) => data[i + k] === b);
  const bom = at(0, 0xef, 0xbb, 0xbf) ? 3 : 0;
  return (
    at(bom, 0x23, 0x21) || // #!
    at(0, 0x4d, 0x5a) || // MZ: Windows
    at(0, 0x7f, 0x45, 0x4c, 0x46) || // ELF
    at(0, 0xfe, 0xed, 0xfa, 0xce) || at(0, 0xfe, 0xed, 0xfa, 0xcf) || at(0, 0xce, 0xfa, 0xed, 0xfe) || at(0, 0xcf, 0xfa, 0xed, 0xfe) ||
    at(0, 0xca, 0xfe, 0xba, 0xbe) || // Mach-O, and a universal one
    at(0, 0x00, 0x61, 0x73, 0x6d) // WebAssembly
  );
}

/** Windows drops dots and spaces at the end of a name, so `run.exe.` runs as `run.exe`. */
const isRunnable = (name: string, data: Uint8Array): boolean => SCRIPT_NAME.test(name.replace(/[. ]+$/, "")) || startsAsProgram(data);

/** One file to install, below its skill's folder. `read` gives the bytes that were shown, or throws. */
interface FileToInstall {
  path: string;
  executable: boolean;
  read(): Promise<Uint8Array>;
}
interface SkillToInstall {
  name: string;
  files: FileToInstall[];
}

interface Preview {
  id: string;
  /** The scope that asked for it. */
  key: string;
  folder: string;
  skills: SkillToInstall[];
  expiresAt: number;
  importing: boolean;
  timer: ReturnType<typeof setTimeout>;
}

type Skipped = SkillImportPreview["skipped"][number];

const PLUGIN_REASON = "This is a plugin, not a skill: it has a .claude-plugin folder, and Claude Code would load it with all its parts. Add it from the Plugins tab";
const LINK_REASON = "This is a link to a folder. Agetor does not follow links, so it did not look inside";

/** Claude takes a skill's folder that holds `.claude-plugin` for a plugin. A disk that ignores case finds any spelling, and a link counts. */
const isPluginFolder = (entries: readonly Dirent[]): boolean =>
  entries.some((e) => e.name.toLowerCase() === ".claude-plugin" && (e.isDirectory() || e.isSymbolicLink()));

/** A link in the copy that leads to a folder, or somewhere this process does not look: outside the copy, or to another link. */
async function linksToFolder(root: string, at: string): Promise<boolean> {
  try {
    const to = path.resolve(path.dirname(path.join(root, at)), await readlink(path.join(root, at)));
    if (path.relative(root, to).startsWith("..") || path.isAbsolute(path.relative(root, to))) return true;
    const st = await lstat(to);
    return !st.isFile();
  } catch {
    // A link to nothing leads nowhere.
    return false;
  }
}

/**
 * The folders below `root` that hold a SKILL.md, `""` for itself, and what looks like one and is left out. What is inside a
 * skill belongs to it. A plugin is looked into: the skills it holds can be taken one by one.
 */
async function findSkills(root: string, hint: string): Promise<{ found: string[]; skipped: Skipped[] }> {
  const found: string[] = [];
  const skipped: Skipped[] = [];
  const queue = [""];
  let seen = 0;
  for (let rel = queue.shift(); rel !== undefined; rel = queue.shift()) {
    const entries = await readdir(path.join(root, rel), { withFileTypes: true });
    if ((seen += entries.length) > SEARCH_MAX_ENTRIES) throw tooBig(hint);
    if (entries.some((e) => isSkillFile(e.name))) {
      if (!isPluginFolder(entries)) {
        found.push(rel);
        continue;
      }
      skipped.push({ folder: rel, reason: PLUGIN_REASON });
    }
    for (const e of entries) {
      // A plugin's own folder holds its description, never a skill.
      if (isLeftOut(e.name) || e.name === "node_modules" || e.name.toLowerCase() === ".claude-plugin") continue;
      const at = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) queue.push(at);
      else if (e.isSymbolicLink() && (await linksToFolder(root, at))) skipped.push({ folder: at, reason: LINK_REASON });
    }
  }
  return { found: found.sort(), skipped: skipped.sort((a, b) => (a.folder < b.folder ? -1 : 1)) };
}

/**
 * Every file below a skill's folder, relative to it. A skill with anything that is not a plain file is left out (`LeftOut`):
 * what it leads to was never shown.
 */
async function listFiles(folder: string): Promise<{ path: string; size: number; executable: boolean }[]> {
  const files: { path: string; size: number; executable: boolean }[] = [];
  const queue = [""];
  for (let rel = queue.shift(); rel !== undefined; rel = queue.shift()) {
    for (const e of (await readdir(path.join(folder, rel), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (isLeftOut(e.name)) continue;
      const at = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) {
        queue.push(at);
        continue;
      }
      const shown = oneLine(at, 300);
      if (e.isSymbolicLink()) throw new LeftOut(`${shown} is a symbolic link. Agetor does not import links, because they can lead out of the skill`);
      if (!e.isFile()) throw new LeftOut(`${shown} is not a regular file, so the skill was not taken`);
      const st = await lstat(path.join(folder, at));
      files.push({ path: at, size: st.size, executable: (st.mode & 0o111) !== 0 });
      if (files.length > IMPORT_MAX_FILES) throw new TooBig();
    }
  }
  return files;
}

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

async function readPlainFile(file: string, maxBytes: number): Promise<Uint8Array> {
  const handle = await open(file, READ_NOFOLLOW);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > maxBytes) throw new Error(`not a file of the expected size: ${file}`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** The copy of a folder keeps its modes, and nothing can be removed from a read-only one. */
async function removeTree(folder: string): Promise<void> {
  const remove = () => rm(folder, { recursive: true, force: true });
  const openUp = async (dir: string): Promise<void> => {
    await chmod(dir, 0o700);
    for (const e of await readdir(dir, { withFileTypes: true })) if (e.isDirectory()) await openUp(path.join(dir, e.name));
  };
  await remove().catch(async () => {
    await openUp(folder);
    await remove();
  });
}

/** Writes the skills below `folder`, one folder each. `folder` is new and Agetor's own. */
async function writeSkills(folder: string, skills: readonly SkillToInstall[]): Promise<void> {
  for (const skill of skills) {
    for (const f of skill.files) {
      const file = path.join(folder, skill.name, ...f.path.split("/"));
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, await f.read(), { flag: "wx", mode: f.executable ? 0o700 : 0o600 });
    }
  }
}

/* ── Where a row comes from ─────────────────────────────────────────────── */

const SOURCES: Record<SkillRow["source"], string> = {
  user: "All my projects",
  project: "Shared with the project",
  plugin: "A plugin",
  managed: "Managed by your organization",
  builtin: "Comes with Claude Code",
  synced: "From your claude.ai account",
};

/**
 * Claude's name for a source (F17). One it has not used before is taken for its own. claude 2.1.352 says `user` and `project`
 * for the account's and the repository's skills and commands (measured through `getSkillsDialog`); the settings files' names are
 * what the plan recorded before.
 */
function sourceOf(source: unknown, name: string): SkillRow["source"] {
  if (source === "syncedSkills") return "synced";
  if (source === "user" || source === "userSettings") return "user";
  if (source === "project" || source === "projectSettings" || source === "localSettings") return "project";
  if (source === "policySettings") return "managed";
  return (typeof source === "string" && /^plugin/i.test(source)) || name.includes(":") ? "plugin" : "builtin";
}

const readOnly = (source: SkillRow["source"]): boolean => source === "plugin" || source === "managed" || source === "synced";

/**
 * A skill of a folder inside the repository has a longer name, with a colon, beside the one of the repository's own folder.
 * Agetor knows no file that switches it or holds it under that name.
 */
const nested = (source: SkillRow["source"], name: string): boolean => (source === "project" || source === "user") && name.includes(":");

/** The switch a file holds for a skill; undefined when it holds none. */
function overrideIn(file: SettingsFileRead, name: string): string | undefined {
  const value = member(member(file.json, "skillOverrides"), name);
  return typeof value === "string" ? value : undefined;
}

/** The state such an entry stands for. A word Agetor does not know is shown as "on". */
function stateIn(file: SettingsFileRead, name: string): SkillState {
  const stored = overrideIn(file, name) as SkillState;
  return STATES.includes(stored) ? stored : "on";
}

/* ── The service ────────────────────────────────────────────────────────── */

export function makeSkills(deps: SkillsDeps): Skills {
  const now = deps.now ?? Date.now;
  const ttlMs = deps.previewTtlMs ?? PREVIEW_TTL_MS;
  const tab = makeSettingsTab(deps);
  const importsDir = path.join(deps.dataDir, "claude-ext-imports");

  const previews = new Map<string, Preview>();
  /** Counts the looks at an import, and the newest one of each scope that has not ended. */
  let previewsStarted = 0;
  const newest = new Map<string, number>();
  /** The folders below `importsDir` in use; any other one was left by a core that ended. */
  const inUse = new Set<string>();
  /** Counts installed skills. A child that answered before the last one has to look at its folders again. */
  let installs = 0;
  const childHasSeen = new Map<string, number>();

  async function openFolder(): Promise<string> {
    ensurePlainDirUnder(deps.dataDir, importsDir);
    chmodSync(importsDir, 0o700);
    const folder = path.join(importsDir, randomUUID());
    inUse.add(path.basename(folder));
    await mkdir(folder, { mode: 0o700 });
    return folder;
  }

  async function dropFolder(folder: string): Promise<void> {
    await removeTree(folder).catch((e: unknown) => {
      console.warn(`[agetor:claude-ext] could not remove ${folder}: ${errnoCode(e) ?? "error"}`);
    });
    inUse.delete(path.basename(folder));
  }

  async function sweepFolders(): Promise<void> {
    if (!isPlainDirBelow(deps.dataDir, importsDir)) return;
    for (const name of await readdir(importsDir)) if (!inUse.has(name)) await dropFolder(path.join(importsDir, name));
  }

  /** Forgets a preview and removes its files, or leaves that to the import that is reading them. */
  async function dropPreview(preview: Preview): Promise<void> {
    clearTimeout(preview.timer);
    previews.delete(preview.id);
    if (!preview.importing) await dropFolder(preview.folder);
  }

  async function harnessOf(id: string): Promise<Harness> {
    const harness = await deps.getHarness(id);
    if (!harness) throw new ExtError("not-found", "That account no longer exists");
    return harness;
  }

  function liveSession(scope: ExtScope): ExtSession | undefined {
    return "task" in scope ? deps.sessions.live().find((s) => s.taskId === scope.task) : undefined;
  }

  /* Listing */

  /** Null when no session can tell: an older host or `claude`, one that ended, a lost request. The files are then the list. */
  async function askSession(scope: ExtScope): Promise<{ skills: SkillsOpResult["skills"]; kind: ExtSession["kind"] } | null> {
    try {
      const session = await deps.sessions.get(scope);
      if (session.kind === "child") {
        const key = `${session.harnessId}\0${session.cwd}`;
        const upTo = installs;
        if ((childHasSeen.get(key) ?? 0) !== upTo) {
          await session.call("reload-skills");
          childHasSeen.set(key, upTo);
        }
      }
      const answer = await session.call<SkillsOpResult>("skills");
      if (!Array.isArray(answer?.skills)) return null;
      return { skills: answer.skills.filter((s) => isObject(s) && typeof s.name === "string" && s.name !== ""), kind: session.kind };
    } catch {
      return null;
    }
  }

  /** The folders in an account's `skills`; null when it is a link, which only a disclaimed child may follow. */
  function skillFolders(configDir: string): { name: string; link: boolean }[] | null {
    const dir = path.join(configDir, "skills");
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (!st) return [];
    if (!st.isDirectory()) return null;
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => ({ name: e.name, link: e.isSymbolicLink() }));
  }

  type Found = Pick<SkillRow, "name" | "displayName" | "description" | "source" | "tokens"> & { state?: SkillState };
  const found = (name: string, description: string, source: "user" | "project"): Found => ({ name, displayName: name, description, source, tokens: null });

  async function discovered(harness: Harness, workdir: string | null, source: "user" | "project"): Promise<Found[]> {
    const { commands } = await deps.listCapabilities({ agent: "claude-code", workdir, harnessHome: harness.home, harnessEnv: harness.env });
    return commands.filter((c) => c.kind === "skill" && c.source === source).map((c) => found(c.name.replace(/^\//, ""), c.description, source));
  }

  /** The account's own skills. What the user keeps elsewhere and links here is read by discovery, never through the link by this process. */
  async function userSkills(harness: Harness): Promise<Found[]> {
    const configDir = claudeConfigDirFor(harness);
    const folders = skillFolders(configDir);
    const linked = folders === null || folders.some((f) => f.link) ? await discovered(harness, null, "user") : [];
    if (folders === null) return linked;
    const links = new Set(folders.filter((f) => f.link).map((f) => f.name));
    const out = linked.filter((s) => links.has(s.name));
    for (const { name, link } of folders) {
      if (link) continue;
      try {
        const { description } = readSkillHeader(readTextNoFollow(path.join(configDir, "skills", name, "SKILL.md"), { maxBytes: SKILL_MD_MAX_BYTES }));
        out.push(found(name, description, "user"));
      } catch {
        // No SKILL.md, or a link at its place: Claude's own folder, not a skill to list.
      }
    }
    return out;
  }

  async function fromFiles(at: SettingsPlace): Promise<Found[]> {
    const harness = await harnessOf(at.context.harnessId);
    // A folder whose `.claude` is an account's own (a task in the home folder) holds that account's skills, not a project's.
    const projectTop = at.folders && !at.folders.accounts.includes(at.folders.top) ? at.folders.top : null;
    const [user, project] = await Promise.all([userSkills(harness), projectTop !== null ? discovered(harness, projectTop, "project") : []]);
    return [...user, ...project].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  /**
   * The folder to open; null when the account has none of that name. On a backup account, the first account's copy where it has
   * one: the next mirror replaces the other.
   */
  async function userSkillPath(at: SettingsPlace): Promise<(name: string) => string | null> {
    const accounts = [...new Set([at.writeAccount, at.context.harnessId])];
    const dirs = await Promise.all(accounts.map(async (id) => claudeConfigDirFor(await harnessOf(id))));
    const listed = dirs.map((dir) => ({ dir, folders: skillFolders(dir) }));
    return (name) => {
      // A `skills` folder that is a link was not looked into, so nothing says the skill is not there.
      const holder = listed.find(({ folders }) => folders === null || folders.some((f) => f.name === name));
      return holder ? path.join(holder.dir, "skills", name) : null;
    };
  }

  /**
   * The folder or file of each project row, in the order the rows come: the k-th row of a name is the k-th skill or command of
   * that name Claude loads (`listClaudeProjectEntries`), as Claude's dialog lists one hidden by a nearer one too. Null for a row
   * none is found for.
   */
  async function projectPaths(at: SettingsPlace, rows: readonly Found[]): Promise<(name: string) => string | null> {
    // A folder whose `.claude` is an account's own (a task in the home folder) holds that account's skills, not a project's.
    const folder = at.folders && !at.folders.accounts.includes(at.folders.top) ? at.folders.top : null;
    const wanted = folder !== null && rows.some((s) => s.source === "project" && !nested(s.source, s.name));
    const harness = wanted ? await harnessOf(at.context.harnessId) : null;
    let entries: ClaudeProjectEntry[] = [];
    if (folder !== null && harness) {
      try {
        entries = await (deps.projectEntries ?? listClaudeProjectEntries)({ workdir: folder, harnessEnv: harness.env });
      } catch {
        // Not knowing where it is only takes "Open" away.
      }
    }
    const taken = new Map<string, number>();
    return (name) => {
      const k = taken.get(name) ?? 0;
      taken.set(name, k + 1);
      return entries.filter((e) => e.name === name)[k]?.path ?? null;
    };
  }

  async function list(scope: ExtScope): Promise<SkillsResponse> {
    const at = await tab.place(scope);
    const [{ files, problems }, asked, userPath] = await Promise.all([tab.read(at), askSession(scope), userSkillPath(at)]);
    const switches = byPrecedence(files);
    const listed: Found[] = asked
      ? asked.skills.map((s) => ({
          name: s.name,
          displayName: oneLine(String(s.display_name || s.name), 200),
          description: oneLine(String(s.description ?? ""), DESCRIPTION_MAX_CHARS),
          source: sourceOf(s.source, s.name),
          tokens: typeof s.tokens === "number" ? s.tokens : null,
          state: STATES.includes(s.state) ? s.state : "on",
        }))
      : await fromFiles(at);
    const projectPath = await projectPaths(at, listed);
    const skills = listed.map((s): SkillRow => {
      const file = readOnly(s.source) ? undefined : switches.find((f) => overrideIn(f, s.name) !== undefined);
      const folder = nested(s.source, s.name) ? null : s.source === "user" ? userPath(s.name) : s.source === "project" ? projectPath(s.name) : null;
      const own = s.source === "project" && at.context.scopes.includes("local") ? "local" : "user";
      return {
        name: s.name,
        displayName: s.displayName,
        description: s.description,
        source: s.source,
        sourceLabel: s.source === "plugin" && s.name.includes(":") ? `The plugin ${s.name.slice(0, s.name.indexOf(":"))}` : SOURCES[s.source],
        state: s.state ?? (file ? stateIn(file, s.name) : "on"),
        tokens: s.tokens,
        path: folder,
        // Where the switch is now, so that using it changes what is in force. A backup's own entry is switched as the user's: the
        // stack's file gets the state, and the copy or `onBackup` brings it to the backup.
        stateScope: !file ? own : file.source === "local" || file.source === "local-worktree" ? "local" : file.source === "project" ? "project" : "user",
        actions: [...(readOnly(s.source) || nested(s.source, s.name) ? [] : ["set-state" as const]), ...(folder ? ["open" as const] : [])],
      };
    });
    return { context: { ...at.context, answeredBy: asked?.kind ?? "files" } satisfies ExtContext, skills, problems };
  }

  /* Installing */

  const skillExists = (name: string): ExtError => invalid(`There is already a skill called ${name} here. Nothing was changed`);
  const throughLink = (link: string): ExtError =>
    new ExtError("ext-settings-symlink", `${link} is a symbolic link, and Agetor does not write through links. Add the skill in the folder it points to`, { path: link });

  /**
   * Removes the working folders of installs that a crash or a kill cut off. Only a real folder of exactly that name, and an old
   * one: another core can be installing into the same account now. Best effort.
   */
  async function sweepInstallFolders(dir: string): Promise<void> {
    for (const name of await readdir(dir).catch(() => [])) {
      if (!INSTALL_FOLDER.test(name)) continue;
      const left = path.join(dir, name);
      try {
        const st = await lstat(left);
        if (st.isDirectory() && now() - Math.max(st.mtimeMs, st.ctimeMs) >= INSTALL_FOLDER_STALE_MS) await removeTree(left);
      } catch (e) {
        console.warn(`[agetor:claude-ext] could not remove ${left}: ${errnoCode(e) ?? "error"}`);
      }
    }
  }

  /** Puts the skills into the account's folder, whole or not at all. Runs under the account's lock. */
  async function installForAccount(writeAccount: string, skills: readonly SkillToInstall[]): Promise<string> {
    const configDir = claudeConfigDirFor(await harnessOf(writeAccount));
    const dir = path.join(configDir, "skills");
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw throughLink(dir);
    ensurePlainDirUnder(configDir, dir);
    await sweepInstallFolders(dir);
    const there = (name: string) => lstatSync(path.join(dir, name), { throwIfNoEntry: false }) !== undefined;
    const taken = skills.find((s) => there(s.name));
    if (taken) throw skillExists(taken.name);
    // One level down, where Claude does not look for skills.
    const tmp = path.join(dir, `.agetor-tmp-${randomUUID()}`);
    const placed: string[] = [];
    try {
      await mkdir(tmp, { mode: 0o700 });
      await writeSkills(tmp, skills);
      for (const { name } of skills) {
        // Again: an agent, or Claude, can have made one since. A rename would replace an empty folder.
        if (there(name)) throw skillExists(name);
        await rename(path.join(tmp, name), path.join(dir, name));
        placed.push(name);
      }
    } catch (e) {
      for (const name of placed) await rm(path.join(dir, name), { recursive: true, force: true });
      throw e;
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
    return dir;
  }

  /** Inside `during`: a delete or archive of the task waits for the copy, which would otherwise bring the folder back. */
  async function installForProject(root: string, skills: readonly SkillToInstall[]): Promise<string> {
    return deps.during(root, async () => {
      const from = await openFolder();
      try {
        await writeSkills(from, skills);
        const copied = await copyTreeIntoTaskDir({ from, root, into: SKILLS_IN_PROJECT, names: skills.map((s) => s.name) });
        if (copied.kind === "exists") throw skillExists(copied.name);
        if (copied.kind === "link") throw throughLink(copied.path);
        return path.join(root, ...SKILLS_IN_PROJECT);
      } finally {
        await dropFolder(from);
      }
    });
  }

  /**
   * What the copy after this install does to the skills of these names on the stack's other accounts. The copy goes file by file:
   * a file of theirs at the same place with other bytes is replaced (`replaces`), and one the new skill does not have stays. A
   * folder that is a link is not copied into: an account whose `skills` folder, or whose folder of the skill, is a link keeps
   * its own (`kept`).
   */
  async function inStack(writeAccount: string, members: readonly string[], skills: readonly SkillToInstall[]) {
    const replaces: StackReplacement[] = [];
    const kept: StackReplacement[] = [];
    for (const id of members) {
      if (id === writeAccount) continue;
      const harness = await deps.getHarness(id);
      if (!harness) continue;
      const entry = (name: string): StackReplacement => ({ harnessId: id, label: harness.label, kind: "skill", text: name });
      const dir = path.join(claudeConfigDirFor(harness), "skills");
      const folder = lstatSync(dir, { throwIfNoEntry: false });
      if (folder?.isSymbolicLink()) kept.push(...skills.map((s) => entry(s.name)));
      if (!folder?.isDirectory()) continue;
      for (const skill of skills) {
        const st = lstatSync(path.join(dir, skill.name), { throwIfNoEntry: false });
        if (st?.isSymbolicLink()) kept.push(entry(skill.name));
        else if (st?.isDirectory() && (await replacesAny(path.join(dir, skill.name), skill))) replaces.push(entry(skill.name));
      }
    }
    return { replaces, kept };
  }

  async function replacesAny(folder: string, skill: SkillToInstall): Promise<boolean> {
    for (const f of skill.files) {
      const parts = f.path.split("/");
      // Nothing behind a link is read: a folder on the way that is a link, or a file, cannot be compared, so it counts as replaced.
      let way: "open" | "missing" | "blocked" = "open";
      for (let i = 1; i < parts.length && way === "open"; i++) {
        const st = lstatSync(path.join(folder, ...parts.slice(0, i)), { throwIfNoEntry: false });
        way = !st ? "missing" : st.isDirectory() ? "open" : "blocked";
      }
      if (way === "blocked") return true;
      if (way === "missing") continue;
      const theirs = path.join(folder, ...parts);
      const st = lstatSync(theirs, { throwIfNoEntry: false });
      if (!st) continue;
      if (!st.isFile()) return true;
      const mine = await f.read();
      if (st.size !== mine.length) return true;
      const bytes = await readPlainFile(theirs, mine.length).catch(() => null);
      if (bytes === null || sha256(bytes) !== sha256(mine)) return true;
    }
    return false;
  }

  /** Makes the undo of `change` take `link` back too. False when that could not be saved: the undo is then of its own file only. */
  async function linkUndo(change: Pick<ExtSettingsResult, "backupId">, link: SettingsBackupLink): Promise<boolean> {
    try {
      if (change.backupId === null) return false;
      await (deps.amendBackup ?? amendBackup)(deps.dataDir, change.backupId, link);
      return true;
    } catch (e) {
      console.warn("[agetor:claude-ext] an undo covers one of the two files a skill switch changed:", e instanceof Error ? e.name : "error");
      return false;
    }
  }

  /**
   * One switch in each of `targets`, all of them or none. The answer is the last one's that changed something, and its undo takes
   * back what the others changed.
   */
  async function editAll(at: SettingsPlace, targets: readonly SettingsTarget[], op: SettingsEditOp): Promise<ExtSettingsResult> {
    let result: ExtSettingsResult | undefined;
    for (const t of targets) {
      let one: ExtSettingsResult;
      try {
        one = await tab.edit(at, t, op);
      } catch (e) {
        if (!result?.changed || result.backupId === null) throw e;
        try {
          await deps.settings.undo(result.backupId);
        } catch {
          throw new ExtError("ext-settings-conflict", `${result.path} was changed, and the other file of this switch could not be: ${e instanceof ExtError ? e.message : "the write failed"}`, { path: result.path });
        }
        // Sessions were told of the change: they are told that it is gone.
        await deps.afterChange(at.context.harnessId, { kind: "settings" }, liveSession(at.scope)).catch(() => undefined);
        throw e;
      }
      if (result?.changed && one.changed && !(await linkUndo(one, { also: result.backupId! }))) {
        one = { ...one, note: `Undo will put back ${one.path} only, not ${result.path}.` };
      }
      if (!result || one.changed) result = one;
    }
    return result!;
  }

  /**
   * A switch asked of a stack's backup account is stored on the first account, and the copy gives it to the backup. An entry the
   * backup holds of its own, which no copy takes away, is removed from its own file when the skill is switched on. The answer
   * then says what the backup's file holds: `mirrored` is true only when it holds the new state. `had`: the switch of its own it
   * went by before the change, undefined for none or the first account's, which the undo's copy brings back by itself.
   */
  async function onBackup(
    at: SettingsPlace, op: Extract<SettingsEditOp, { kind: "skill-state" }>, first: ExtSettingsResult, had: unknown,
  ): Promise<Partial<ExtSettingsResult>> {
    const own = { kind: "own", harnessId: at.context.harnessId } as const;
    const holds = async (): Promise<unknown> => {
      const { json } = await deps.settings.read(own);
      if (json === null) throw new Error("unreadable");
      return member(member(json, "skillOverrides"), op.name);
    };
    const wants = op.state === "on" ? undefined : op.state;
    try {
      let entry = await holds();
      const out: Partial<ExtSettingsResult> = {};
      if (entry !== wants && op.state === "on") {
        const edited = await deps.settings.edit(own, op);
        if (edited.changed && first.changed) {
          // The undo of the stack's file is the one that changes what every account of it gets, so it is kept when both changed,
          // and gives this account its own entry back.
          if (had === undefined && first.note !== undefined) {
            // The copy gave it back the entry the stack's switch had replaced, and said so; that one is out now too.
            out.note = `${first.note} ${at.context.harnessLabel}’s own switch for this skill was then taken out, so the skill is on there.`;
          } else if (had !== undefined && !(await linkUndo(first, { own: { harnessId: own.harnessId, name: op.name, value: had } }))) {
            out.note = [first.note, `Undo will not give ${at.context.harnessLabel} its own switch for this skill back.`].filter(Boolean).join(" ");
          }
        } else if (edited.changed) {
          Object.assign(out, { changed: true, backupId: edited.backupId, path: (await deps.settings.read(own)).path });
          try {
            Object.assign(out, await deps.afterChange(at.context.harnessId, { kind: "settings" }, liveSession(at.scope)));
          } catch (e) {
            console.warn("[agetor:claude-ext] a skill switch is stored, but running sessions were not told:", e instanceof Error ? e.name : "error");
          }
        }
        entry = await holds();
      }
      // The asked account holds the new state now. Every other account has it only when the copy said so, or when what the copy
      // left out was this account's own entry alone.
      const othersHaveIt = first.mirrored || (first.kept !== undefined && first.kept.length > 0 && first.kept.every((k) => k.harnessId === at.context.harnessId));
      return { ...out, mirrored: entry === wants && othersHaveIt };
    } catch {
      // Its file could not be read: nothing says it has the change.
      return { mirrored: false };
    }
  }

  /**
   * One question for everything installing into the account would replace on the stack's other accounts: their own skills of
   * these names, and what the copy that follows takes from them (`account-write.ts`), which brings these skills' folders only
   * (`copyOf`). The first call only names the skills to the request; the gate (`check`) then asks with both lists, and the last
   * call asks when only the skills are left.
   */
  async function askOnce(at: SettingsPlace, skills: readonly SkillToInstall[]): Promise<void> {
    const stack = at.context.stack;
    const theirs = stack ? (await inStack(stack.writeAccount, stack.members, skills)).replaces : [];
    const copy = copyOf(skills);
    try {
      assertReplacements(theirs, copy);
    } catch (e) {
      if (!(e instanceof ExtError) || e.code !== "ext-stack-replaces") throw e;
    }
    await deps.accountWrite.check(at.context.harnessId, copy);
    assertReplacements(theirs, copy);
  }

  /** What the copy after an install brings: these folders only. A backup's own CLAUDE.md or other skills are no part of it (R2-S1). */
  const copyOf = (skills: readonly SkillToInstall[]) => ({ touched: skills.map((s) => `skills/${s.name}`) });

  /**
   * Into the account's folder, then copied to the stack's other accounts. The answer's part about the copy (`mirrored`, `kept`,
   * `note`, only on a stack): with what the copy itself says, an account that keeps its own skill of a name because its folder
   * is a link, which no copy goes into.
   */
  async function installForStack(at: SettingsPlace, skills: readonly SkillToInstall[]) {
    let linked: StackReplacement[] = [];
    let savedOn = at.context.harnessId;
    const done = await deps.accountWrite.withCopy(at.context.harnessId, async ({ writeAccount, members }) => {
      // Again under the lock: a skill a backup made since is asked about, together with what was asked before.
      const found = await inStack(writeAccount, members, skills);
      assertReplacements(found.replaces);
      linked = found.kept;
      savedOn = writeAccount;
      return installForAccount(writeAccount, skills);
    }, copyOf(skills));
    return { dir: done.result, copy: await copyAnswer(done, linked, savedOn) };
  }

  /** What an answer says of the copy to the stack: nothing off a stack. */
  async function copyAnswer(copy: CopyOutcome, linked: readonly StackReplacement[], savedOn: string): Promise<Partial<SkillCreateResponse>> {
    if (!copy.stacked) return {};
    const id = (r: StackReplacement) => `${r.harnessId}\0${r.kind}\0${r.text}`;
    const known = new Set(copy.kept.map(id));
    const more = linked.filter((r) => !known.has(id(r)));
    const kept = [...copy.kept, ...more];
    const label = (await deps.getHarness(savedOn))?.label ?? savedOn;
    const note = [copy.note, more.length > 0 ? copyNote({ savedOn: label, notCopiedTo: [], kept: more }) : undefined].filter(Boolean).join(" ");
    return { mirrored: copy.copied && more.length === 0, ...(kept.length > 0 ? { kept } : {}), ...(note ? { note } : {}) };
  }

  /** The folder the skills are in now, what is left to do in running sessions, and what the answer says of the stack's copy. */
  async function install(scope: ExtScope, at: SettingsPlace, to: SkillScope, skills: readonly SkillToInstall[]) {
    if (to !== "user" && to !== "project") throw invalid("Say where: user or project");
    // A project's skill goes into the session's own folder: the nearest of those Claude loads skills from (`claudeSkillFolders`),
    // so that it is the one `/name` runs, and the one the list shows.
    const target = tab.target(at, to, "add");
    if (target.kind === "user") await askOnce(at, skills);
    const placed = target.kind === "user"
      ? await installForStack(at, skills)
      : "folder" in target ? { dir: await installForProject(target.folder, skills), copy: {} } : null;
    if (placed === null) throw invalid("Say where: user or project");
    const { dir, copy } = placed;
    installs += 1;
    try {
      return { dir, copy, left: await deps.afterChange(at.context.harnessId, { kind: "skills" }, liveSession(scope)) };
    } catch (e) {
      // The files are there. Saying it failed would only make the user run into "there is already a skill called that".
      console.warn("[agetor:claude-ext] a skill is installed, but running sessions were not told:", e instanceof Error ? e.name : "error");
      return { dir, copy, left: { waiting: 0, held: false } };
    }
  }

  return {
    list,

    async reload(scope) {
      const { context } = await tab.place(scope);
      const session = await deps.sessions.get(scope);
      if (session.kind === "live" && deps.sessions.turnOpen(session)) {
        // Claude takes it at the end of the turn.
        const left = await deps.afterChange(context.harnessId, { kind: "skills" }, session);
        return { ok: true, ...left, count: (await session.call<SkillsOpResult>("skills")).skills.length };
      }
      const { count } = await session.call<{ count: number }>("reload-skills");
      // Asked of an account, it means the account's running sessions: the child that counted has nobody to serve but this window.
      const left = session.kind === "child" ? await deps.afterChange(context.harnessId, { kind: "skills" }) : { waiting: 0, held: false };
      return { ok: true, ...left, count };
    },

    async setState(scope, name, { state, scope: to }) {
      if (typeof name !== "string" || name === "") throw invalid("The skill's name is missing");
      if (!STATES.includes(state)) throw invalid("A skill can be on, off, user-invocable-only or name-only");
      const at = await tab.place(scope);
      const target = tab.target(at, to, "add");
      const asked = await askSession(scope);
      const rows = asked?.skills.filter((s) => s.name === name).map((s) => sourceOf(s.source, s.name)) ?? [];
      if (name.includes(":") || (rows.length > 0 && rows.every(readOnly))) {
        if (rows.includes("managed")) throw invalid("Your organization manages this skill, so it cannot be switched here");
        if (rows.includes("synced")) throw invalid("This skill comes from your claude.ai account, so it cannot be switched here");
        if (rows.length > 0 && rows.every((r) => nested(r, name))) {
          throw invalid("This skill is in a folder inside the repository. Agetor cannot switch it; use /skills in Claude Code");
        }
        throw invalid(rows.includes("plugin") ? "This skill comes with a plugin. Switch the plugin on or off instead" : "Agetor cannot switch a skill whose name has a colon: it comes with a plugin or from a folder inside the repository");
      }
      // A leftover switch of a skill that is gone can still be removed, and with no session to ask, not knowing a skill proves nothing.
      if (asked && rows.length === 0 && state !== "on") throw new ExtError("not-found", "This account has no skill of that name");

      const { files } = await tab.read(at);
      const held = byPrecedence(files).filter((f) => overrideIn(f, name) !== undefined);
      const op = { kind: "skill-state", name, state } as const;
      // Claude reads the working folder's own local file too, under the main checkout's: an entry there changes with the main
      // checkout's, or it decides once that one holds none. The main checkout's goes last, so that the answer's undo belongs to
      // the file that decides.
      const inWorktree = to === "local" && held.some((f) => f.source === "local-worktree");
      const targets = inWorktree ? [tab.target(at, "local-worktree"), target] : [target];
      let result = await editAll(at, targets, op);
      // The file Claude goes by now. An edited one holds the new state, or no entry when that is "on": then the next one decides.
      const edited = new Set<SettingsFileRead["source"]>(targets.map((t) => t.kind));
      const onABackup = target.kind === "user" && at.context.harnessId !== at.writeAccount;
      // The backup's own entry follows the stack's file: `onBackup` removes it for "on", and the copy replaces it otherwise.
      if (onABackup) edited.add("own");
      const decides = PRECEDENCE.find((source) => (edited.has(source) ? state !== "on" : held.some((f) => f.source === source)));
      const other = decides && !edited.has(decides) ? held.find((f) => f.source === decides) : undefined;
      const inForce = other ? stateIn(other, name) : state;
      if (other && inForce !== state) {
        if (state === "on" && !result.changed) throw invalid(`This skill is switched to ${inForce} in ${other.path}. Switch it on there`);
        const where = `The change is stored, but Claude goes by ${other.path}, where this skill is switched to ${inForce}. Change it there too`;
        // The stack copy's note, when there is one, is kept beside it.
        result = { ...result, note: result.note === undefined ? where : `${result.note} ${where}` };
      }
      if (onABackup) return { ...result, ...(await onBackup(at, op, result, held.flatMap((f) => (f.source === "own" ? [overrideIn(f, name)] : []))[0])) };
      return result;
    },

    async create(scope, { name, description, body, scope: to }) {
      if (typeof name !== "string" || !NAME.test(name)) throw invalid("A skill's name is made of a to z, 0 to 9 and -, at most 64 of them, and does not start with -");
      if (isReserved(name)) throw invalid(`${RESERVED_REASON}. Choose another name`);
      if (typeof description !== "string" || typeof body !== "string") throw invalid("The skill needs a description and a text");
      const text = description.trim();
      if (text === "") throw invalid("Say what the skill is for: Claude decides by it when to use the skill");
      if (text.length > DESCRIPTION_MAX_CHARS || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(text)) throw invalid(`The description must be one line of at most ${DESCRIPTION_MAX_CHARS} characters`);
      if (body.length > BODY_MAX_CHARS) throw invalid(`The skill's text can have at most ${BODY_MAX_CHARS} characters`);
      const at = await tab.place(scope);
      const bytes = new TextEncoder().encode(`---\nname: ${yamlText(name)}\ndescription: ${yamlText(text)}\n---\n\n${body.trim()}\n`);
      const { dir, left, copy } = await install(scope, at, to, [{ name, files: [{ path: "SKILL.md", executable: false, read: async () => bytes }] }]);
      return { ok: true, ...left, ...copy, name, path: path.join(dir, name) };
    },

    async previewImport(scope, body) {
      await deps.context(scope);
      const { path: from, git } = (isObject(body) ? body : {}) as { path?: unknown; git?: unknown };
      if ((from === undefined) === (git === undefined)) throw invalid("Give a folder or a Git address");
      const address = git === undefined ? null : checkGitAddress(git);
      if (address === null && (typeof from !== "string" || !path.isAbsolute(from) || from.includes("\0"))) throw invalid("The folder must be an absolute path");
      const source = address ?? path.resolve(from as string);
      const key = JSON.stringify(scope);
      // The scope's newest look wins: one that started before it and ends after it is dropped with its files.
      const mine = ++previewsStarted;
      newest.set(key, mine);

      await sweepFolders();
      const taken = await openFolder();
      let folder: string | null = null;
      try {
        if (address !== null) await takeRepository(address, taken, { timeoutMs: deps.gitTimeoutMs ?? GIT_TIMEOUT_MS, maxBytes: deps.cloneMaxBytes ?? CLONE_MAX_BYTES });
        else await takeFolder(source, taken);

        const hint = address === null ? "Choose the folder of one skill." : "Copy the repository yourself, then import the folder of one skill.";
        const { found: at, skipped } = await findSkills(taken, hint);
        folder = await openFolder();
        const shown: SkillImportCandidate[] = [];
        const files: SkillImportFile[] = [];
        const skills: SkillToInstall[] = [];
        const firstOf = new Map<string, string>();
        let total = 0;
        /** What one skill's folder holds, read whole; `LeftOut` or `TooBig` when the skill cannot be taken. */
        const readSkill = async (rel: string) => {
          const inside = await listFiles(path.join(taken, rel));
          const header = inside.find((f) => f.path === "SKILL.md") ?? inside.find((f) => isSkillFile(f.path));
          if (!header || header.size > SKILL_MD_MAX_BYTES) throw new LeftOut("Its SKILL.md is not a text file Agetor can read");
          const read = async (file: string, max: number) =>
            readPlainFile(path.join(taken, rel, ...file.split("/")), max).catch(() => {
              throw new LeftOut(`${oneLine(file, 300)} could not be read, so the skill was not taken`);
            });
          const { name: ownName } = readSkillHeader(new TextDecoder().decode(await read(header.path, SKILL_MD_MAX_BYTES)));
          const name = rel === "" ? (folderName(ownName) ?? folderName(address === null ? path.basename(source) : lastPart(address))) : folderName(path.posix.basename(rel));
          if (name === null) throw new LeftOut("It has no name Agetor can use: letters, digits and -");
          return { inside, header, name, read };
        };
        for (const rel of at) {
          let skill: Awaited<ReturnType<typeof readSkill>>;
          try {
            skill = await readSkill(rel);
          } catch (e) {
            // One skill that cannot be taken leaves the others to choose from.
            if (e instanceof TooBig) skipped.push({ folder: rel, reason: SKILL_TOO_BIG });
            else if (e instanceof LeftOut) skipped.push({ folder: rel, reason: e.reason });
            else throw e;
            continue;
          }
          const { inside, header, name, read } = skill;
          const size = inside.reduce((sum, f) => sum + f.size, 0);
          // What does not fit is left out, and the rest can still be taken.
          if (files.length + inside.length > IMPORT_MAX_FILES || total + size > IMPORT_MAX_BYTES) {
            skipped.push({ folder: rel, reason: inside.length > IMPORT_MAX_FILES || size > IMPORT_MAX_BYTES ? SKILL_TOO_BIG : NO_ROOM });
            continue;
          }
          if (isReserved(name)) {
            skipped.push({ folder: rel, reason: RESERVED_REASON });
            continue;
          }
          const first = firstOf.get(name);
          if (first !== undefined) {
            skipped.push({ folder: rel, reason: `Another skill here has the same name, ${name}: the one in ${first || "this folder"}` });
            continue;
          }
          // Every file is read before anything of the skill is kept or listed, so one that cannot be read leaves nothing behind.
          const datas: Uint8Array[] = [];
          try {
            // One at a time: a skill can hold a thousand files, more than a process may have open.
            for (const f of inside) datas.push(await read(f.path, f === header ? SKILL_MD_MAX_BYTES : IMPORT_MAX_BYTES));
          } catch (e) {
            if (!(e instanceof LeftOut)) throw e;
            skipped.push({ folder: rel, reason: e.reason });
            continue;
          }
          firstOf.set(name, rel);
          total += size;
          // What is shown and approved comes from the bytes that are hashed and installed, never from an earlier read of the file.
          const skillMdText = new TextDecoder().decode(datas[inside.indexOf(header)]);

          const own = folder;
          const toInstall: FileToInstall[] = [];
          for (const [i, f] of inside.entries()) {
            const data = datas[i]!;
            const [kept, hash] = [path.join(own, name, ...f.path.split("/")), sha256(data)];
            await mkdir(path.dirname(kept), { recursive: true, mode: 0o700 });
            await writeFile(kept, data, { flag: "wx", mode: f.executable ? 0o700 : 0o600 });
            files.push({ path: rel === "" ? f.path : `${rel}/${f.path}`, size: data.length, executable: f.executable, script: isRunnable(f.path, data) });
            toInstall.push({
              path: f.path,
              executable: f.executable,
              // Any program of the user's can write to this folder: only the bytes that were listed are installed.
              async read() {
                const again = await readPlainFile(kept, data.length).catch(() => null);
                if (again === null || sha256(again) !== hash) throw new ExtError("ext-changed", "The files are not the ones that were shown any more. Look at them again");
                return again;
              },
            });
          }
          shown.push({ name, description: readSkillHeader(skillMdText).description, folder: rel, text: shownText(skillMdText), turnsOn: skillTurnsOn(skillMdText) });
          skills.push({ name, files: toInstall });
        }
        skipped.sort((a, b) => (a.folder < b.folder ? -1 : 1));
        if (skills.length === 0) {
          if (skipped.length === 0) throw invalid("There is no skill here: no folder with a SKILL.md file");
          const why = skipped.slice(0, 3).map((s) => `${s.folder || "This folder"}: ${s.reason}.`).join(" ");
          throw invalid(`There is no skill here that Agetor can import. ${oneLine(why, 1_000)}`);
        }
        const replaced = (): ExtError => new ExtError("ext-changed", "A newer look at an import replaced this one. Use the newer one");
        if (newest.get(key) !== mine) throw replaced();

        const last = [...previews.values()].find((p) => p.key === key);
        if (last) await dropPreview(last);
        while (previews.size >= PREVIEWS_KEPT) await dropPreview(previews.values().next().value!);
        // Again: a newer look can have started while those were removed.
        if (newest.get(key) !== mine) throw replaced();
        const id = randomUUID();
        const expiresAt = now() + ttlMs;
        const timer = setTimeout(() => {
          const preview = previews.get(id);
          if (preview) void dropPreview(preview);
        }, ttlMs);
        timer.unref?.();
        previews.set(id, { id, key, folder, skills, expiresAt, importing: false, timer });
        folder = null;
        const listed = skipped.length > SKIPPED_LISTED
          ? [...skipped.slice(0, SKIPPED_LISTED), { folder: "…", reason: `And ${skipped.length - SKIPPED_LISTED} more folders left out for these reasons` }]
          : skipped;
        return { previewId: id, source, skills: shown, files, skipped: listed, expiresAt };
      } finally {
        if (newest.get(key) === mine) newest.delete(key);
        await dropFolder(taken);
        if (folder !== null) await dropFolder(folder);
      }
    },

    async importPreviewed(scope, { previewId, scope: to, names }) {
      const at = await tab.place(scope);
      const preview = typeof previewId === "string" ? previews.get(previewId) : undefined;
      if (!preview || now() >= preview.expiresAt) {
        if (preview) await dropPreview(preview);
        throw new ExtError("not-found", "This preview is no longer kept. Look at the files again, then import them");
      }
      const chosen = choose(preview.skills, names);
      if (preview.importing) throw invalid("This import is already running");
      preview.importing = true;
      let done = false;
      try {
        const { left, copy } = await install(scope, at, to, chosen);
        done = true;
        return { ok: true, ...left, ...copy, names: chosen.map((s) => s.name) };
      } finally {
        preview.importing = false;
        // One that failed (the name is taken) can be tried again elsewhere until it expires.
        if (done || !previews.has(preview.id)) await dropPreview(preview);
      }
    },
  };
}

/** The skills of a preview that `names` asks for, in the preview's order. No `names` is all of them; an empty list is none, and refused. */
function choose(skills: readonly SkillToInstall[], names: unknown): SkillToInstall[] {
  if (names === undefined) return [...skills];
  if (!Array.isArray(names) || !names.every((n): n is string => typeof n === "string")) throw invalid("names must be a list of skill names");
  if (names.length === 0) throw invalid("Choose at least one skill to import");
  const shown = new Set(skills.map((s) => s.name));
  const unknown = names.find((n) => !shown.has(n));
  if (unknown !== undefined) throw invalid(`${oneLine(unknown, 100) || "A name"} is not one of the skills that were shown. Look at the files again`);
  const wanted = new Set(names);
  return skills.filter((s) => wanted.has(s.name));
}
