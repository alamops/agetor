/**
 * The only writer of Claude's settings files for the extensions manager (docs/plans/claude-mcp-plugins-parity.md §3.10): typed
 * edits of permission rules, extra folders, skill switches and hooks, each of them strict about what it reads, safe against a
 * change made meanwhile, and undoable. `hook-installer.ts` cleans the local file at every launch under the same path lock.
 *
 * A file is parsed and written again with its own indent, line ends and final whitespace, so a file laid out the usual way
 * (Claude's own, an editor's) is byte-identical outside the edited entry. One laid out by hand, such as a short list on one line,
 * comes back in the usual layout with the same keys, order and values. A file whose values or order JavaScript cannot write
 * back (`rewriteProblem`) is refused and left as it is.
 */

import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import type { HookEntry, RuleBehavior, SkillState } from "../../shared/claude-ext.ts";
import { checkPermissionRule } from "../../shared/claude-permissions.ts";
import type { Harness } from "../../shared/types.ts";
import { claudeConfigDirFor } from "../harness-config-root.ts";
import { withAccountConfigLock, type ReplacedOriginal } from "../harness-mirror.ts";
import { taskDirExists, taskDirLexists } from "../task-dir-fs.ts";
import { withSettingsChange } from "./account-write.ts";
import {
  amendBackup,
  dropBackup,
  excludeLocalSettings,
  isProjectKind,
  loadBackup,
  projectSettingsFile,
  saveBackup,
  settingsFileIo,
  textHash,
  userSettingsFile,
  withSettingsPathLock,
  withSettingsPathLocks,
  type SettingsBackup,
  type SettingsFile,
  type SettingsFileIo,
} from "./settings-files.ts";
import { ExtError, type AccountWrite, type CliFolders, type SettingsEdit, type SettingsEditOp, type SettingsTarget } from "./types.ts";

export interface SettingsEditDeps {
  /** An edit or undo of `user` runs inside it, so it lands on the stack's first account and is mirrored. */
  accountWrite: AccountWrite;
  /** The queue of one account (`withAccountConfigLock`): an edit of `own` runs in it, and nothing is copied after it. */
  lockAccount?: typeof withAccountConfigLock;
  /** `harnesses.getByIdOrKind`. */
  getHarness(id: string): Promise<Harness | null | undefined>;
  /** Where the originals are kept. */
  dataDir: string;
  /** Keeps a project folder from being removed during a write, which would bring it back. */
  during?: CliFolders["during"];
  /** Tests only. */
  io?: SettingsFileIo;
}

type Json = Record<string, unknown>;

export function makeSettingsEdit(deps: SettingsEditDeps): SettingsEdit {
  const io = deps.io ?? settingsFileIo;
  const lockAccount = deps.lockAccount ?? withAccountConfigLock;
  const during = deps.during ?? ((_folder, work) => work());
  const folderOf = (target: SettingsTarget): string | undefined => ("folder" in target ? target.folder : undefined);

  async function accountOf(harnessId: string): Promise<Harness> {
    const harness = await deps.getHarness(harnessId);
    if (!harness) throw new ExtError("not-found", "That account no longer exists");
    if (harness.kind !== "claude-code") throw new ExtError("invalid", "That account is not a Claude Code account");
    return harness;
  }

  async function resolve(target: SettingsTarget): Promise<SettingsFile> {
    if (target.kind === "user" || target.kind === "own") return userSettingsFile(claudeConfigDirFor(await accountOf(target.harnessId)), target.kind);
    if (!("folder" in target) || !isProjectKind(target.kind)) throw new ExtError("invalid", "Unknown settings file");
    if (!path.isAbsolute(target.folder)) throw new ExtError("invalid", "The project folder must be an absolute path");
    return projectSettingsFile(target);
  }

  /** `change` makes the edit in the document, and is false when the file says so already. */
  async function editFile(target: SettingsTarget, change: (doc: Json, file: string) => boolean): Promise<{ backupId: string | null; changed: boolean }> {
    const file = await resolve(target);
    // The write creates `.claude` when it is missing; it must not bring back a project folder that is gone.
    if ("folder" in target && !(await taskDirExists(file.root))) {
      throw new ExtError("not-found", `The folder ${file.root} does not exist or cannot be read`);
    }
    let created = false;
    const result = await withSettingsPathLock(file.path, async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const before = await io.readForEdit(file);
        const doc = parseForRewrite(before, file.path);
        if (!change(doc, file.path)) return { backupId: null, changed: false };
        const after = serializeLike(doc, before);
        // Claude, an editor or an agent may have saved the file since: start again from what it holds now.
        if ((await io.readForEdit(file)) !== before) continue;
        const backupId = await saveBackup(deps.dataDir, { target, path: file.path, before, wrote: textHash(after) });
        try {
          await io.write(file, after);
        } catch (e) {
          dropBackup(deps.dataDir, backupId);
          throw e;
        }
        created = before === null;
        return { backupId, changed: true };
      }
      throw new ExtError("ext-settings-conflict", `${file.path} keeps changing. Nothing was changed; try again.`, { path: file.path });
    });
    // After the lock: a slow git must not hold up a launch that waits for this file.
    if (created && (file.kind === "local" || file.kind === "local-worktree")) await excludeLocalSettings(file.root);
    return result;
  }

  /** The account's own file, in its own queue and never copied: a backup's own entry, changed or taken out. */
  async function onOwnAccount<T>(harnessId: string, work: () => Promise<T>): Promise<T> {
    return lockAccount((await accountOf(harnessId)).id, work);
  }

  /** Puts back what each backup holds: every file or, when one was changed since or cannot be written, none of them. */
  async function restore(...backups: SettingsBackup[]): Promise<void> {
    const files: { file: SettingsFile; before: string | null; wrote: string }[] = [];
    for (const { target, path: saved, before, wrote } of backups) {
      const file = await resolve(target);
      if (file.path !== saved) {
        throw new ExtError("ext-changed", "This account's settings are in another folder now, so the change cannot be undone");
      }
      files.push({ file, before, wrote });
    }
    await withSettingsPathLocks(files.map(({ file }) => file.path), async () => {
      const found: string[] = [];
      for (const { file, wrote } of files) {
        const now = await io.readForEdit(file);
        if (now === null || textHash(now) !== wrote) {
          throw new ExtError("ext-settings-conflict", `${file.path} was changed after that edit, so it was left as it is.`, { path: file.path });
        }
        found.push(now);
      }
      for (const [i, { file, before }] of files.entries()) {
        try {
          if (before === null) await io.remove(file);
          else await io.write(file, before);
        } catch (e) {
          await takeBack(files.slice(0, i), found, file);
          throw e;
        }
      }
    });
  }

  /** `failed` could not be put back, so those already put back get again what the edit wrote. Runs inside their locks. */
  async function takeBack(done: readonly { file: SettingsFile; before: string | null }[], found: readonly string[], failed: SettingsFile): Promise<void> {
    for (const [i, { file, before }] of done.entries()) {
      try {
        // Saved by someone else in between: theirs stays.
        if ((await io.readForEdit(file)) !== before) throw new Error("changed meanwhile");
        await io.write(file, found[i]!);
      } catch {
        throw new ExtError(
          "ext-settings-conflict",
          `Only a part of the change was undone: ${file.path} is as it was before, and ${failed.path} could not be written. Change it there by hand.`,
          { path: failed.path },
        );
      }
    }
  }

  /** The backups one undo of a project's file puts back: its own, and that of the other file the same change wrote. */
  async function withOther(backup: SettingsBackup): Promise<SettingsBackup[]> {
    if (backup.also === undefined) return [backup];
    const other = loadBackup(deps.dataDir, backup.also);
    if (folderOf(other.target) === undefined) throw new ExtError("not-found", "The original of that change is no longer saved, so it cannot be undone");
    // A file that is gone holds nothing of the change: it was deleted, or its worktree was removed (and maybe cut again since).
    return (await taskDirLexists(other.path)) === false ? [backup] : [other, backup];
  }

  /** The switch of a skill in an account's own file, undefined for none. Throws when the file cannot be read. */
  async function ownSwitch(harnessId: string, name: string): Promise<unknown> {
    const text = await io.read(await resolve({ kind: "own", harnessId }));
    const doc = text === null ? {} : parseObject(text);
    if (!doc) throw new Error("not a JSON object");
    const switches = own(doc, "skillOverrides");
    return isObject(switches) ? own(switches, name) : undefined;
  }

  /**
   * Gives a stack's backup account the skill switch of its own back that the undone change took out. It had none left after the
   * change, so `before` (what it held right before the undo) says whether the person set it again meanwhile, and what it holds
   * now is that or what the copy of the undone file (`copied`) brought. The answer is why it was not put back, if it was not.
   */
  async function giveBack(mine: NonNullable<SettingsBackup["own"]>, before: unknown, copied: unknown): Promise<string | undefined> {
    const what = `had its own switch for the skill ${mine.name}`;
    let label = "Another account of the stack";
    try {
      label = (await accountOf(mine.harnessId)).label;
      const was = (value: unknown, of: unknown) => value === undefined || isDeepStrictEqual(value, of);
      if (!was(before, mine.value)) return `${label} ${what}. It was changed since, so it was not put back.`;
      let changedSince = false;
      await onOwnAccount(mine.harnessId, () => editFile({ kind: "own", harnessId: mine.harnessId }, (doc, file) => {
        const switches = objectAt(doc, "skillOverrides", file);
        const now = own(switches, mine.name);
        changedSince = !was(now, mine.value) && !isDeepStrictEqual(now, copied);
        if (changedSince || isDeepStrictEqual(now, mine.value)) return false;
        put(switches, mine.name, mine.value);
        return true;
      }));
      return changedSince ? `${label} ${what}. It was changed since, so it was not put back.` : undefined;
    } catch {
      return `${label} ${what}. Its settings could not be changed, so it was not put back.`;
    }
  }

  /** Keeps with the original what the copy of the change replaced on other accounts. The answer is why the undo will not give it back. */
  async function noteReplaced(backupId: string | null, replaced: ReplacedOriginal[]): Promise<string | undefined> {
    if (backupId === null) return undefined;
    try {
      await amendBackup(deps.dataDir, backupId, { replaced });
      return undefined;
    } catch (e) {
      console.warn(`[agetor:claude-ext] an undo will not give back what its change replaced: ${e instanceof Error ? e.name : "error"}`);
      return "Undo will not give the stack’s other accounts back what this change replaced there; the stack’s Restore does.";
    }
  }

  return {
    async edit(target, op) {
      const checked = checkEdit(op);
      const make = (doc: Json, file: string): boolean => applyEdit(doc, checked, file);
      if (target.kind === "own") {
        if (op.kind === "rule-add" || op.kind === "folder-add" || op.kind === "hook-add") {
          throw new ExtError("invalid", "Nothing is added to one account of a stack alone: add it to the stack, and it is copied to every account.");
        }
        return { ...(await onOwnAccount(target.harnessId, () => editFile(target, make))), copied: true };
      }
      if (target.kind !== "user") return { ...(await during(folderOf(target), () => editFile(target, make))), copied: true };
      // The gate judges the copy of the file as it will be once this edit is made.
      const change = (doc: Json): Json | null => {
        try {
          return applyEdit(doc, checked, "settings.json") ? doc : null;
        } catch {
          return null;
        }
      };
      let copies = true;
      const { result, copied, kept, note, replaced } = await withSettingsChange(change, () => deps.accountWrite.withCopy(target.harnessId, ({ writeAccount, mirrorsSettings }) => {
        // Safe mode copies the skill switches, never rules, folders or hooks.
        copies = mirrorsSettings || checked.kind === "skill-state";
        return editFile({ kind: "user", harnessId: writeAccount }, make);
      }));
      const notes = [note, replaced && (await noteReplaced(result.backupId, replaced))].filter((t) => t !== undefined).join(" ");
      return { ...result, copied: copied && copies, ...(kept.length > 0 ? { kept } : {}), ...(notes === "" ? {} : { note: notes }) };
    },

    async undo(backupId) {
      const backup = loadBackup(deps.dataDir, backupId);
      const { target } = backup;
      // Nothing is copied after an undo of one account's own file or of a repository's.
      const alone = { copied: true, stacked: false, kept: [] };
      if (target.kind === "own") {
        await onOwnAccount(target.harnessId, () => restore(backup));
        return alone;
      }
      if (target.kind !== "user") {
        const all = await withOther(backup);
        // Every folder is kept while the undo writes, not only the first file's.
        await all.reduceRight<() => Promise<void>>((inner, { target: t }) => () => during(folderOf(t), inner), () => restore(...all))();
        return alone;
      }
      // The gate judges the copy of the file as the undo leaves it: what it held before the edit (no file: nothing).
      const was = backup.before === null ? {} : parseObject(backup.before);
      const mine = backup.own;
      let ownBefore: unknown;
      const { copied, stacked, kept, note } = await withSettingsChange(() => (was === null ? null : structuredClone(was)), () =>
        deps.accountWrite.withCopy(target.harnessId, async ({ writeAccount }) => {
          // The account has become a backup of another one since: the next mirror would overwrite what is restored here.
          if (writeAccount !== target.harnessId) {
            throw new ExtError("ext-changed", "This account now takes its settings from another one, so the change cannot be undone");
          }
          if (mine) ownBefore = await ownSwitch(mine.harnessId, mine.name).catch(() => undefined);
          await restore(backup);
        }, { giveBack: backup.replaced }));
      // Once the first account's lock is let go and the copy has run: it takes the backup account's own, and brings the undone file.
      const switches = was === null ? undefined : own(was, "skillOverrides");
      const left = mine && await giveBack(mine, ownBefore, isObject(switches) ? own(switches, mine.name) : undefined);
      const notes = [note, left].filter((t) => t !== undefined).join(" ");
      return { copied: copied && left === undefined, stacked, kept, ...(notes === "" ? {} : { note: notes }) };
    },

    /**
     * Reads the file of the account it is given, also for a backup account. An account's file that is a link throws
     * `ext-settings-symlink`. `linked`, only when true: a project's file read through a link, which no edit changes.
     */
    async read(target) {
      const file = await resolve(target);
      const [text, linked] = await Promise.all([io.read(file), io.linked(file)]);
      return { exists: text !== null, json: text === null ? {} : parseObject(text), path: file.path, ...(linked === true ? { linked } : {}) };
    },
  };
}

/* ── Text ───────────────────────────────────────────────────────────────── */

const BOM = "\uFEFF";

function withoutBom(text: string): string {
  return text.startsWith(BOM) ? text.slice(1) : text;
}

/** The document, `{}` for a file that holds nothing but whitespace (Claude reads it as no settings), null when it is not a JSON object. */
function parseObject(text: string): Json | null {
  const body = withoutBom(text).trim();
  if (body === "") return {};
  try {
    const value: unknown = JSON.parse(body);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The document to edit, `{}` for no file. Throws `ext-settings-unparsable` for a file that is not a JSON object or that could not
 * be written back as it is (`rewriteProblem`). `hook-installer.ts` uses it too, so both writers leave the same files alone.
 */
export function parseForRewrite(text: string | null, file: string): Json {
  if (text === null) return {};
  const doc = parseObject(text);
  if (!doc) throw unparsable(file, "it is not valid JSON");
  const problem = rewriteProblem(withoutBom(text));
  if (problem) throw unparsable(file, problem);
  return doc;
}

function unparsable(file: string, why: string): ExtError {
  return new ExtError("ext-settings-unparsable", `Agetor did not change ${file}: ${why}. Fix it by hand, then try again.`, { path: file });
}

/** Two spaces and a final newline for a new file; else what the file has, its byte order mark included. */
export function serializeLike(doc: Json, text: string | null): string {
  const bom = text?.startsWith(BOM) ? BOM : "";
  const given = withoutBom(text ?? "");
  const body = given.trim();
  if (body === "" || body === "{}") return `${bom}${JSON.stringify(doc, null, 2)}${body === "" ? "\n" : trailingSpace(given)}`;
  // A raw line break cannot sit inside a JSON string, so the first one before a key or a value is the layout's.
  const indent = /\n([ \t]+)\S/.exec(body)?.[1] ?? "";
  const out = JSON.stringify(doc, null, indent);
  return bom + (body.includes("\r\n") ? out.replace(/\n/g, "\r\n") : out) + trailingSpace(given);
}

function trailingSpace(text: string): string {
  return text.slice(text.trimEnd().length);
}

const TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"|-?\d[\d.eE+-]*|[{}[\],]/g;

/**
 * Why writing this (valid) document back would change something nobody edited, or null. JSON.parse keeps the last of two equal
 * keys, rounds a number it cannot hold and moves number-like keys to the front; a byte that is not UTF-8 is already lost.
 */
function rewriteProblem(text: string): string | null {
  if (text.includes("\uFFFD")) return "it holds characters that are not valid UTF-8 text";
  /** One frame per open bracket: an object's keys in file order, or null for a list. */
  const open: (string[] | null)[] = [];
  let keyNext = false;
  for (const [token] of text.matchAll(TOKEN)) {
    if (token === "{" || token === "[") {
      open.push(token === "{" ? [] : null);
      keyNext = token === "{";
    } else if (token === "}" || token === "]") {
      const problem = keysProblem(open.pop() ?? []);
      if (problem) return problem;
      keyNext = false;
    } else if (token === ",") {
      keyNext = open.at(-1) !== null;
    } else if (token.startsWith('"')) {
      if (keyNext) open.at(-1)?.push(JSON.parse(token) as string);
      keyNext = false;
    } else if (!sameNumber(token)) {
      return "it holds a number that would be rounded";
    }
  }
  return null;
}

function keysProblem(keys: string[]): string | null {
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) return `it has the key ${JSON.stringify(key.slice(0, 60))} twice in one place`;
    seen.add(key);
  }
  if (!keys.some((k) => /^\d+$/.test(k))) return null;
  const written = Object.keys(Object.fromEntries(keys.map((k) => [k, 0])));
  return written.every((k, i) => k === keys[i]) ? null : "it has keys that are plain numbers, whose order would change";
}

function sameNumber(literal: string): boolean {
  const n = Number(literal);
  return Number.isFinite(n) && decimal(literal) === decimal(String(n));
}

/** A number literal as sign, significant digits and exponent, so `1.0`, `1` and `10e-1` read alike. */
function decimal(literal: string): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(literal)!;
  const digits = (m[2]! + (m[3] ?? "")).replace(/^0+/, "");
  const significant = digits.replace(/0+$/, "");
  if (significant === "") return "0";
  return `${m[1]}${significant}e${Number(m[4] ?? 0) - (m[3] ?? "").length + (digits.length - significant.length)}`;
}

/* ── The typed edits ────────────────────────────────────────────────────── */

const BEHAVIORS: readonly RuleBehavior[] = ["allow", "ask", "deny"];
const SKILL_STATES: readonly SkillState[] = ["on", "off", "user-invocable-only", "name-only"];
const CONTROL = /[\u0000-\u001f\u007f]/;

function invalid(message: string): never {
  throw new ExtError("invalid", message);
}

function checkText(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim() === "") invalid(`${what} is missing`);
  if (CONTROL.test(value)) invalid(`${what} must be one line of text`);
  return value;
}

/** A copy: an edit waits for locks, and the caller's object must not change under it. */
function checkHook(entry: HookEntry, what: string): HookEntry {
  if (!isObject(entry) || !isObject(entry.config)) invalid(`${what} is missing`);
  if (typeof entry.matcher !== "string") invalid("The hook's matcher must be text");
  return {
    event: checkText(entry.event, "The hook's event"),
    matcher: entry.matcher,
    config: JSON.parse(JSON.stringify(entry.config)) as Json,
  };
}

function checkNewHook(entry: HookEntry): HookEntry {
  const hook = checkHook(entry, "The hook");
  checkText(hook.config.type, "The hook's type");
  return hook;
}

/** The edit, checked and normalized. What names an entry to remove is never held to the rules for a new one: a bad rule must be removable. */
function checkEdit(op: SettingsEditOp): SettingsEditOp {
  switch (op.kind) {
    case "rule-add":
    case "rule-remove": {
      if (!BEHAVIORS.includes(op.behavior)) invalid("A rule must be allow, ask or deny");
      if (op.kind === "rule-remove") {
        if (typeof op.rule !== "string") invalid("The rule is missing");
        return { ...op };
      }
      const rule = checkText(op.rule, "The rule").trim();
      const accepted = checkPermissionRule(rule, op.behavior);
      if (!accepted.ok) invalid(`Claude would not accept that rule. ${accepted.reason}`);
      return { ...op, rule };
    }
    case "folder-add":
      return { ...op, folder: checkText(op.folder, "The folder").trim() };
    case "folder-remove":
      if (typeof op.folder !== "string") invalid("The folder is missing");
      return { ...op };
    case "skill-state":
      if (!SKILL_STATES.includes(op.state)) invalid("Unknown skill state");
      return { ...op, name: checkText(op.name, "The skill's name") };
    case "hook-add":
      return { kind: op.kind, entry: checkNewHook(op.entry) };
    case "hook-update":
      return { kind: op.kind, expect: checkHook(op.expect, "The hook to change"), next: checkNewHook(op.next) };
    case "hook-remove":
      return { kind: op.kind, expect: checkHook(op.expect, "The hook to remove") };
    default:
      return invalid("Unknown settings change");
  }
}

/** Makes the edit in `doc`; false when the file already says so. Throws `not-found` or `ext-changed` with nothing written. */
function applyEdit(doc: Json, op: SettingsEditOp, file: string): boolean {
  switch (op.kind) {
    case "rule-add":
      return addTo(doc, op.behavior, op.rule, file);
    case "rule-remove":
      return removeFrom(doc, op.behavior, op.rule, file, "That rule is");
    case "folder-add":
      return addTo(doc, "additionalDirectories", op.folder, file);
    case "folder-remove":
      return removeFrom(doc, "additionalDirectories", op.folder, file, "That folder is");
    case "skill-state":
      return setSkill(doc, op.name, op.state, file);
    case "hook-add":
      return addHook(doc, op.entry, file);
    case "hook-update":
      return updateHook(doc, op.expect, op.next, file);
    case "hook-remove":
      removeHook(doc, op.expect, file);
      return true;
  }
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An own key only: a skill or event named like something on `Object.prototype` is an ordinary name. */
function own(obj: Json, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function put(obj: Json, key: string, value: unknown): void {
  Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
}

/** The object at `key`, made when missing. Anything else there is not ours to replace. */
function objectAt(obj: Json, key: string, file: string): Json {
  const value = own(obj, key);
  if (isObject(value)) return value;
  if (value !== undefined) throw unparsable(file, `"${key}" is not an object`);
  const made: Json = {};
  put(obj, key, made);
  return made;
}

function listAt(obj: Json, key: string, file: string): unknown[] {
  const value = own(obj, key);
  if (Array.isArray(value)) return value;
  if (value !== undefined) throw unparsable(file, `"${key}" is not a list`);
  const made: unknown[] = [];
  put(obj, key, made);
  return made;
}

/** `permissions.allow`, `ask`, `deny` and `additionalDirectories` are lists of text. */
function addTo(doc: Json, list: string, text: string, file: string): boolean {
  const entries = listAt(objectAt(doc, "permissions", file), list, file);
  if (entries.includes(text)) return false;
  entries.push(text);
  return true;
}

/** Every copy of it: one left behind would stay in force. The emptied list stays; only what was asked for is taken out. */
function removeFrom(doc: Json, list: string, text: string, file: string, what: string): boolean {
  const permissions = objectAt(doc, "permissions", file);
  const entries = listAt(permissions, list, file);
  const left = entries.filter((e) => e !== text);
  if (left.length === entries.length) throw new ExtError("not-found", `${what} not in ${file}`);
  put(permissions, list, left);
  return true;
}

function setSkill(doc: Json, name: string, state: SkillState, file: string): boolean {
  const overrides = objectAt(doc, "skillOverrides", file);
  const now = own(overrides, name);
  if (state === "on") {
    if (now === undefined) return false;
    delete overrides[name];
    return true;
  }
  if (now === state) return false;
  put(overrides, name, state);
  return true;
}

/* Hooks. `hooks.<Event>` is a list of groups, each `{matcher?, hooks: [config, …]}`; no matcher and "" mean the same. */

interface HookPlace {
  groups: unknown[];
  group: Json;
  configs: unknown[];
  index: number;
}

function groupMatcher(group: Json): unknown {
  return group.matcher ?? "";
}

function addHook(doc: Json, entry: HookEntry, file: string): boolean {
  const groups = listAt(objectAt(doc, "hooks", file), entry.event, file);
  // Claude runs two equal hooks of one event and matcher once, so a second copy would change nothing.
  if (findHook(groups, entry)) return false;
  // Only a group with nothing but a matcher and hooks: another key on it would apply to the new hook too.
  const group = groups.find(
    (g): g is Json => isObject(g) && groupMatcher(g) === entry.matcher && Array.isArray(g.hooks)
      && Object.keys(g).every((k) => k === "matcher" || k === "hooks"),
  );
  if (group) (group.hooks as unknown[]).push(entry.config);
  else groups.push(entry.matcher === "" ? { hooks: [entry.config] } : { matcher: entry.matcher, hooks: [entry.config] });
  return true;
}

function findHook(groups: unknown[], entry: HookEntry): HookPlace | null {
  for (const group of groups) {
    if (!isObject(group) || groupMatcher(group) !== entry.matcher || !Array.isArray(group.hooks)) continue;
    const index = group.hooks.findIndex((config) => isDeepStrictEqual(config, entry.config));
    if (index >= 0) return { groups, group, configs: group.hooks, index };
  }
  return null;
}

/** Where the entry is. `ext-changed` when its event and matcher have hooks but not this one, `not-found` when they have none. */
function expectHook(doc: Json, expect: HookEntry, file: string): HookPlace {
  const groups = listAt(objectAt(doc, "hooks", file), expect.event, file);
  const place = findHook(groups, expect);
  if (place) return place;
  if (groups.some((g) => isObject(g) && groupMatcher(g) === expect.matcher && Array.isArray(g.hooks) && g.hooks.length > 0)) {
    throw new ExtError("ext-changed", `That hook is not what ${file} holds now. Look at it again before you change it.`);
  }
  throw new ExtError("not-found", `That hook is not in ${file}`);
}

function updateHook(doc: Json, expect: HookEntry, next: HookEntry, file: string): boolean {
  const { group, configs, index } = expectHook(doc, expect, file);
  if (isDeepStrictEqual(expect, next)) return false;
  if (next.event === expect.event && (next.matcher === expect.matcher || configs.length === 1)) {
    configs[index] = next.config;
    if (next.matcher !== expect.matcher) {
      if (next.matcher === "") delete group.matcher;
      else put(group, "matcher", next.matcher);
    }
    return true;
  }
  // Another event, or a matcher the group's other hooks do not share: it moves to the end of where it belongs now.
  removeHook(doc, expect, file);
  addHook(doc, next, file);
  return true;
}

/**
 * A group exists to hold hooks, so unlike an emptied rule list it goes with its last one (its matcher would be left over, and the
 * next hook added would silently join it), and the event's key with its last group. `hooks` itself stays.
 */
function removeHook(doc: Json, expect: HookEntry, file: string): void {
  const { groups, group, configs, index } = expectHook(doc, expect, file);
  configs.splice(index, 1);
  if (configs.length > 0) return;
  groups.splice(groups.indexOf(group), 1);
  if (groups.length === 0) delete (doc.hooks as Json)[expect.event];
}
