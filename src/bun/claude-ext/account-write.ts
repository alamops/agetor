/**
 * A change to one account's Claude configuration (docs/plans/claude-mcp-plugins-parity.md §3.11, §7.2). In a stack it is made on
 * the first account, whichever one was asked, because the mirror copies that one over the others; the copy follows as soon as the
 * change is done. Sign-ins do not come here: they belong to one account and are never copied.
 *
 * The replace gate (docs/architecture/claude-extensions.md): before a change, the copy that would follow it is worked out dry
 * (`mirrorReplacements`, the mirror's own decisions). What it would take from another account of the stack that only that account
 * has is named, and the change is refused with `ext-stack-replaces` until the request accepts exactly that list
 * (`withAcceptedReplacements`). What the mirror wrote there itself is not the account's own, and the first account loses nothing:
 * it is the source. A change that a `claude` command makes is judged on the files as it will leave them (`AccountWriteOptions`
 * `predict`); after any change, still under the first account's lock, the gate runs again on the files as they are now, and an
 * account with an entry nobody accepted is left out of the copy (`CopyOutcome`); the others get it. The copy brings only what the
 * change touched, with the records and files of the plugins and marketplaces that switches on, and the gate asks only about that.
 *
 * A key the change took away goes from the other accounts too: one whose own entry the copy had replaced gets that back, one that
 * changed it since, or had set the same itself, keeps it, and the answer names both. An undo gets back what the change's copy replaced also where the first
 * account keeps a value (`CopyOutcome.replaced`, `AccountWriteOptions.giveBack`).
 *
 * The change is stored whatever becomes of its copy. What a copy did not bring is in the answer, and stays missing until a copy
 * of the same files succeeds: another change of them, the stack's Save, or a swap to that account.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, randomBytes } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { redactHookConfig, type ExtStackView, type StackReplacement } from "../../shared/claude-ext.ts";
import { SAFE_MODE_EXCLUDED_SETTINGS_KEYS } from "../../shared/harness-mirror.ts";
import type { Harness, HarnessStack } from "../../shared/types.ts";
import { harnesses } from "../db-async.ts";
import { claudeConfigDirFor, claudeJsonDirFor } from "../harness-config-root.ts";
import { readKeyBackups } from "../harness-mirror-backup.ts";
import { isUnownedRow, mirrorProvenance } from "../harness-mirror-provenance.ts";
import {
  changedGateKeys,
  changedMergedKeys,
  leftOutKey,
  mirrorReplacements,
  mirrorStack,
  withAccountConfigLock,
  type MirrorGateDocs,
  type MirrorFate,
  type MirrorOptions,
  type MirrorReplacement,
  type MirrorResult,
  type ReplacedOriginal,
} from "../harness-mirror.ts";
import { harnessStacks } from "../harness-stacks.ts";
import { readAccountFileText } from "../no-follow.ts";
import { taskDirLexists } from "../task-dir-fs.ts";
import { hookText } from "./hooks.ts";
import { ExtError, type AccountWrite, type AccountWriteOptions, type CopyOutcome, type PredictedChange } from "./types.ts";

type Json = Record<string, unknown>;
/** As config-read.ts: `.claude.json` is the one file of an account that grows this much. */
const CLAUDE_JSON_MAX_BYTES = 64 * 1024 * 1024;

type Ctx = { writeAccount: string; members: string[]; mirrorsSettings: boolean };

export interface AccountWriteDeps {
  /** `harnesses.getByIdOrKind`. */
  getHarness(id: string): Promise<Harness | null | undefined>;
  /** `harnessStacks.getByMember`, by the account's own id. */
  stackOf(harnessId: string): Promise<HarnessStack | null>;
  /** The queue of one account that every mirror write and Restore of it also runs in. It cannot be re-entered. */
  withLock: typeof withAccountConfigLock;
  /**
   * Copies the first account over every other one, or over `targetHarnessId` alone; `only` what a change touched, `giveBack` what
   * an undo returns (`MirrorOptions`). Takes the lock of each account it writes.
   */
  mirror(stack: HarnessStack, opts?: CopyRun): Promise<MirrorResult>;
  /** What that copy would replace that the other accounts have of their own (`mirrorReplacements`). Reads only, takes no lock. */
  replacements(stack: HarnessStack, gate?: GateRun): Promise<MirrorReplacement[]>;
  /** Whether something is at a path, without following it; null when that cannot be told. An account's folder can lead through a link. */
  lexists(p: string): Promise<boolean | null>;
  /** The text of an account's file. Throws as `readFileSync` does. */
  readText(p: string): string;
}

type CopyRun = { only?: readonly string[]; giveBack?: readonly ReplacedOriginal[]; targetHarnessId?: string; around?: MirrorOptions["around"] };

/** The files a prediction may name (`PredictedChange`). */
const PREDICTED_FILES = ["settings.json", ".claude.json", "plugins/installed_plugins.json", "plugins/known_marketplaces.json"] as const;

/** One dry run of the copy: `mirrorReplacements`'s options. */
export interface GateRun {
  /** The change about to be made, per file. */
  edit?: PredictedChange;
  /** What the copy will bring; absent: everything. */
  only?: readonly string[];
  /** Filled with the first account's files as read, before `edit`. */
  seen?: MirrorGateDocs;
  /** The first account's files before a change made since (an earlier run's `seen`). */
  before?: ReadonlyMap<string, Record<string, unknown>>;
  /** Filled with what a backup keeps of its own of a key the change took away (`MirrorGate.kept`). */
  kept?: MirrorReplacement[];
  /** What the copy gives back: it is the account's own again, so nobody is asked about it. */
  giveBack?: readonly ReplacedOriginal[];
}

/** A change of the first account's `settings.json` about to be made, applied to a copy of the document; null for no change. */
export type SettingsChange = (doc: Json) => Json | null;

/**
 * `edit`, adding to `keys` the keys of its files it changes each time it is applied, as `leftOutKey` names them. The gate applies
 * it to what the first account holds just before the change is made, so these are the keys the change touches.
 */
function notingKeys(edit: PredictedChange, keys: Set<string>): PredictedChange {
  const out: PredictedChange = {};
  for (const rel of PREDICTED_FILES) {
    const change = edit[rel];
    if (!change) continue;
    out[rel] = (doc) => {
      const before = structuredClone(doc);
      const after = change(doc);
      for (const key of changedMergedKeys(rel, before, after ?? before)) keys.add(leftOutKey(rel, key));
      return after;
    };
  }
  return out;
}

/** The request's settings change and the predicted one, applied in that order; undefined when there is neither. */
function editsOf(change: SettingsChange | undefined, predict: PredictedChange | undefined): PredictedChange | undefined {
  const predicted = predict?.["settings.json"];
  const settings: SettingsChange | undefined = change && predicted
    ? (doc) => {
      const first = change(doc);
      return predicted(first ?? doc) ?? first;
    }
    : (change ?? predicted);
  const out: PredictedChange = { ...(settings ? { "settings.json": settings } : {}) };
  for (const rel of PREDICTED_FILES) if (rel !== "settings.json" && predict?.[rel]) out[rel] = predict[rel];
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * What the copy after a change brings (`MirrorOptions.only`): the files it edits and the ones it says it touches; undefined for
 * everything, empty for nothing (the change writes nothing of the account's).
 */
function onlyOf(edits: PredictedChange | undefined, touched: readonly string[] | undefined): string[] | undefined {
  if (!edits && !touched) return undefined;
  const files = new Set<string>(Object.keys(edits ?? {}));
  for (const rel of touched ?? []) files.add(rel.split(":")[0]!);
  return [...files];
}

/** A number for each prediction and settings change: a gate is the same one only for the same objects. */
const identities = new WeakMap<object, number>();
let identityCount = 0;
function identityOf(o: object | undefined): string {
  if (o === undefined) return "";
  let id = identities.get(o);
  if (id === undefined) identities.set(o, (id = ++identityCount));
  return String(id);
}

const realDeps: AccountWriteDeps = {
  getHarness: (id) => harnesses.getByIdOrKind(id),
  stackOf: (harnessId) => harnessStacks.getByMember(harnessId),
  withLock: withAccountConfigLock,
  // Design B (owner decisions O11, O17): the copy after a change made here never replaces a backup's own entry of a merged file;
  // it leaves it and names it (`keepOwn`). The dry runs decide the same, so they find nothing of that kind to ask about.
  mirror: (stack, opts = {}) => mirrorStack(stack, { ...opts, keepOwn: true }),
  replacements: (stack, gate = {}) => mirrorReplacements(stack, { ...gate, keepOwn: true }),
  lexists: taskDirLexists,
  readText: (p) => readAccountFileText(p, CLAUDE_JSON_MAX_BYTES),
};

function viewOf(stack: HarnessStack | null): ExtStackView | null {
  const first = stack?.members[0];
  if (!stack || !first) return null;
  return {
    writeAccount: first.harnessId,
    members: stack.members.map((m) => m.harnessId),
    // Safe mode promises to leave the other accounts' rules and hooks alone (docs/architecture/harness-stacks.md).
    mirrorsSettings: stack.mirrorMode !== "safe",
  };
}

/** An account's place in a stack, or null when it is in none. `harnessId` may be a kind, as `Task.agent` can. */
export type StackView = (harnessId: string) => Promise<ExtStackView | null>;

export function makeStackView(overrides: Partial<Pick<AccountWriteDeps, "getHarness" | "stackOf">> = {}): StackView {
  const deps = { ...realDeps, ...overrides };
  return async (harnessId) => viewOf(await deps.stackOf((await deps.getHarness(harnessId))?.id ?? harnessId));
}

/* ── What a request accepted ────────────────────────────────────────────── */

/** One request: what it accepted, and everything named to it so far, so that the person always sees one list. */
interface Asking {
  /** False once the request's work has ended: what it started and outlives it is not part of the request. */
  open: boolean;
  accepted: ReadonlySet<string>;
  named: Map<string, StackReplacement>;
  /** A gate ran in this request. */
  gated?: boolean;
  /** `assertReplacements` refused before any gate ran: the gate's part is added to its error (`withAcceptedReplacements`). */
  extraFirst?: boolean;
  /** What the account write that follows `assertReplacements` will copy, for the gate's part of that error. */
  pending?: AccountWriteOptions;
  /**
   * Gates that passed in this request, by `gateKey` (the stack, what the copy brings and the prediction), with the first account's
   * files as that gate read them and the keys its prediction touched: the account write of the same request with the same
   * prediction asks nothing again (something may already be changed then, as a server switch is made in the session before its
   * account write), and the gate after the change judges from them.
   */
  checked: Map<string, { seen: MirrorGateDocs; keys: string[] }>;
}

const asking = new AsyncLocalStorage<Asking>();
const changing = new AsyncLocalStorage<{ change: SettingsChange; open: boolean }>();

/**
 * The request under way, if any. A promise, timer or callback started inside a request keeps its store after the request has
 * answered: such background work must not take the request's accepted list, or skip a gate that request already passed.
 */
function request(): Asking | undefined {
  const at = asking.getStore();
  return at?.open ? at : undefined;
}

/** The settings change of the account write under way, if any; one that has ended says nothing to what outlives it. */
function settingsChange(): SettingsChange | undefined {
  const at = changing.getStore();
  return at?.open ? at.change : undefined;
}

/**
 * Each entry of `accept` is the first characters of a hash of one replacement: the token lists exactly what was shown, and the
 * values behind it. Two hooks that differ only in a masked header are two entries. A value enters only through a keyed hash whose
 * key never leaves this process, so a token says nothing about a value; a token from before a restart asks again.
 */
const ID_CHARS = 10;
const VALUE_KEY = randomBytes(32);
/** The values behind an entry `describeReplacements` built, hashed: part of its id. */
const valueDigests = new WeakMap<StackReplacement, string>();

function idOf(r: StackReplacement): string {
  return createHash("sha256").update(`${r.harnessId}\0${r.kind}\0${r.text}\0${valueDigests.get(r) ?? ""}`).digest("base64url").slice(0, ID_CHARS);
}

const digestOf = (value: unknown): string => createHmac("sha256", VALUE_KEY).update(canonical(value)).digest("base64url");

function acceptedIds(accept: string | null): Set<string> {
  const ids = new Set<string>();
  if (accept === null || !/^[A-Za-z0-9_-]*$/.test(accept) || accept.length % ID_CHARS !== 0) return ids;
  for (let i = 0; i < accept.length; i += ID_CHARS) ids.add(accept.slice(i, i + ID_CHARS));
  return ids;
}

/** The token that accepts exactly `list`: the same list in any order gives the same token. */
export function acceptToken(list: readonly StackReplacement[]): string {
  return [...new Set(list.map(idOf))].sort().join("");
}

/**
 * Runs one request's work: `accept` (the query parameter `ACCEPT_REPLACE_PARAM`, null when absent) is the `accept` of an earlier
 * `ext-stack-replaces`, and lets through exactly the replacements it listed. A list that has grown since is asked about again.
 */
export function withAcceptedReplacements<T>(accept: string | null, work: () => Promise<T>): Promise<T> {
  const at: Asking = { open: true, accepted: acceptedIds(accept), named: new Map(), checked: new Map() };
  return asking.run(at, async () => {
    try {
      return await work();
    } catch (e) {
      // A gate that ran named its part already.
      if (!(e instanceof ExtError) || e.code !== "ext-stack-replaces" || !at.extraFirst || at.gated) throw e;
      // The change asked about its own entries before its account write ran: what that write's copy replaces belongs in the
      // same question, or the person would be asked twice. Only what that copy brings (`assertReplacements`'s `copy`).
      const edits = editsOf(undefined, at.pending?.predict);
      const only = onlyOf(edits, at.pending?.touched);
      for (const harnessId of new Set([...at.named.values()].map((r) => r.harnessId))) {
        if (only?.length === 0) break;
        const stack = await realDeps.stackOf(harnessId).catch(() => null);
        if (!stack) continue;
        const found = await realDeps.replacements(stack, { ...(edits ? { edit: edits } : {}), ...(only ? { only } : {}) }).catch(() => []);
        for (const r of describeReplacements(found)) at.named.set(idOf(r), r);
      }
      throw replacesError([...at.named.values()]);
    } finally {
      at.open = false;
    }
  });
}

/** Whether the request under way accepted exactly this entry. */
export function isAccepted(r: StackReplacement): boolean {
  return request()?.accepted.has(idOf(r)) === true;
}

function replacesError(list: StackReplacement[]): ExtError {
  const byAccount = new Map<string, { label: string; n: number }>();
  for (const r of list) {
    const at = byAccount.get(r.harnessId) ?? { label: r.label, n: 0 };
    at.n++;
    byAccount.set(r.harnessId, at);
  }
  const parts = [...byAccount.values()].map((a) => `${a.n} ${a.n === 1 ? "entry" : "entries"} that only ${a.label} has`);
  return new ExtError(
    "ext-stack-replaces",
    `Copying this change to the other accounts of the stack would replace ${parts.join(" and ")}. Nothing was changed.`,
    { replaces: list, accept: acceptToken(list) },
  );
}

/**
 * Names `list` to the request and throws `ext-stack-replaces` with everything named to it so far, unless every entry of that was
 * accepted. Outside `withAcceptedReplacements` nothing is ever accepted.
 */
function requireAccepted(list: readonly StackReplacement[]): void {
  const at = request();
  if (!at) {
    if (list.length > 0) throw replacesError([...list]);
    return;
  }
  for (const r of list) at.named.set(idOf(r), r);
  if (list.every((r) => at.accepted.has(idOf(r)))) return;
  throw replacesError([...at.named.values()]);
}

/**
 * For a change that replaces more than the copy of settings does, such as a skill's folder on another account of the stack:
 * throws `ext-stack-replaces` unless the request accepted these too. The error lists them together with whatever the account
 * write's own gate named in the same request, so the person sees one list and one answer lets the change through: call it
 * before the account write (the gate then names its part in the same error), or inside it, where the gate has already run.
 * `copy`: the options that account write will be given, so that the gate's part is about what its copy brings.
 */
export function assertReplacements(extra: StackReplacement[], copy?: AccountWriteOptions): void {
  const at = request();
  if (at && !at.gated && extra.some((r) => !at.accepted.has(idOf(r)))) {
    at.extraFirst = true;
    if (copy) at.pending = copy;
  }
  requireAccepted(extra);
}

/**
 * Runs `work`, an account write that changes the first account's `settings.json` by `change`: the gate then judges the copy of
 * the file as it will be after the change, so that adding the first rule to a file with none still asks before the backups'
 * rules are replaced. For `settings-edit.ts`.
 */
export function withSettingsChange<T>(change: SettingsChange, work: () => Promise<T>): Promise<T> {
  const at = { change, open: true };
  return changing.run(at, async () => {
    try {
      return await work();
    } finally {
      at.open = false;
    }
  });
}

/* ── What the copy would replace, as the person reads it ────────────────── */

const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const own = (o: unknown, key: string): unknown => (isObj(o) && Object.hasOwn(o, key) ? o[key] : undefined);
const texts = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isObj(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

const RULE_LISTS = ["allow", "ask", "deny"] as const;

function hooksIn(value: unknown): { event: string; matcher: string; config: Json; key: string }[] {
  if (!isObj(value)) return [];
  return Object.entries(value).flatMap(([event, groups]) =>
    (Array.isArray(groups) ? groups.filter(isObj) : []).flatMap((group) => {
      const matcher = typeof group.matcher === "string" ? group.matcher : "";
      return (Array.isArray(group.hooks) ? group.hooks.filter(isObj) : []).map((config) => ({
        event,
        matcher,
        config,
        key: canonical([event, group.matcher ?? "", config]),
      }));
    }));
}

type Entry = Omit<StackReplacement, "harnessId" | "label"> & {
  /** The real value behind the row, when its text does not say all of it: only ever hashed (`digestOf`). */
  value?: unknown;
};

/** How a key of a merged file is named to the person, never with its value, which may be a secret. */
function describeKey(file: string, key: string): Omit<StackReplacement, "harnessId" | "label"> {
  const setting = (text: string) => ({ kind: "setting" as const, text });
  // A registry's entry reads apart from the switch or declaration in the settings: the two are asked about and accepted apart.
  if (file === "plugins/installed_plugins.json") return key.startsWith("plugins.") ? setting(`plugin ${key.slice("plugins.".length)} (install record)`) : setting(`${file} ${key}`);
  if (file === "plugins/known_marketplaces.json") return setting(`marketplace ${key} (record)`);
  const [container, ...rest] = key.split(".");
  const name = rest.join(".");
  switch (file === ".claude.json" && container === "projects" ? "projects" : container) {
    case "env":
      return setting(`env ${name}`);
    case "mcpServers":
      return setting(`MCP server ${name}`);
    case "enabledPlugins":
      return setting(`plugin ${name}`);
    case "extraKnownMarketplaces":
      return setting(`marketplace ${name}`);
    case "skillOverrides":
      return { kind: "skill", text: name };
    case "projects": {
      // `projects.<folder>.mcpServers.<name>`, or a server switched on or off there: the folder itself may hold dots.
      for (const list of ["mcpServers", "disabledMcpServers", "enabledMcpServers"]) {
        const at = key.lastIndexOf(`.${list}.`);
        if (at < 0) continue;
        const server = key.slice(at + list.length + 2);
        const folder = key.slice("projects.".length, at);
        return setting(list === "mcpServers" ? `MCP server ${server} of ${folder}` : `MCP server ${server} switched ${list === "disabledMcpServers" ? "off" : "on"} in ${folder}`);
      }
      return setting(key);
    }
    default:
      return setting(key);
  }
}

/**
 * The entries of one replaced value that only the account has: not in what the copy writes there, nor in what the first account
 * held before the change (that one the change itself takes away, for every account). A rule, folder or hook of a replaced
 * `permissions` or `hooks` is one entry each; anything else is one setting, named without its value, which may be a secret.
 */
function entriesOf(r: MirrorReplacement): Entry[] {
  const theirs = [r.next, r.before?.value];
  if (r.file === "settings.json" && r.key === "permissions" && isObj(r.own)) {
    const out: Entry[] = [];
    for (const behavior of RULE_LISTS) {
      for (const rule of new Set(texts(r.own[behavior]))) {
        if (!theirs.some((t) => texts(own(t, behavior)).includes(rule))) out.push({ kind: "rule", text: `${behavior} ${rule}` });
      }
    }
    for (const folder of new Set(texts(r.own.additionalDirectories))) {
      if (!theirs.some((t) => texts(own(t, "additionalDirectories")).includes(folder))) out.push({ kind: "folder", text: folder });
    }
    for (const [key, value] of Object.entries(r.own)) {
      if ((RULE_LISTS as readonly string[]).includes(key) || key === "additionalDirectories") continue;
      if (!theirs.some((t) => canonical(own(t, key)) === canonical(value))) out.push({ kind: "setting", text: `permissions.${key}`, value });
    }
    return out;
  }
  if (r.file === "settings.json" && r.key === "hooks" && isObj(r.own)) {
    const known = new Set(theirs.flatMap((t) => hooksIn(t).map((h) => h.key)));
    return hooksIn(r.own)
      .filter((h) => !known.has(h.key))
      .map((h) => ({ kind: "hook" as const, text: `${h.event}${h.matcher ? ` ${h.matcher}` : ""}: ${hookText(redactHookConfig(h.config))}`, value: h.config }));
  }
  if (r.before && canonical(r.own) === canonical(r.before.value)) return [];
  return [{ ...describeKey(r.file, r.key), value: r.own }];
}

/** The list the person is shown, one entry per row, in the stack's order. Rows that read the same are one, bound to every value behind it. */
export function describeReplacements(found: readonly MirrorReplacement[]): StackReplacement[] {
  const out = new Map<string, { item: StackReplacement; digests: Set<string> }>();
  for (const r of found) {
    for (const { value, ...e } of entriesOf(r)) {
      const item: StackReplacement = { harnessId: r.harnessId, label: r.label, ...e };
      const row = `${item.harnessId}\0${item.kind}\0${item.text}`;
      const at = out.get(row) ?? { item, digests: new Set<string>() };
      if (value !== undefined) at.digests.add(digestOf(value));
      out.set(row, at);
    }
  }
  return [...out.values()].map(({ item, digests }) => {
    valueDigests.set(item, [...digests].sort().join("."));
    return item;
  });
}

const rowOf = (r: StackReplacement): string => `${r.harnessId}\0${r.kind}\0${r.text}`;
const digestsOf = (r: StackReplacement): string[] => (valueDigests.get(r) ?? "").split(".").filter((d) => d !== "");

/**
 * Whether one of `named` covers `r`: the same row, with every value behind `r` among its own. A later gate may find fewer values
 * behind a row than the one that named it (the change took one away): what was named of it still stands. With `accepted`, only
 * a named entry the request accepted counts.
 */
function coveredBy(r: StackReplacement, named: Iterable<StackReplacement>, accepted?: ReadonlySet<string>): boolean {
  if (accepted?.has(idOf(r)) === true) return true;
  const mine = digestsOf(r);
  for (const n of named) {
    if (rowOf(n) !== rowOf(r) || (accepted && !accepted.has(idOf(n)))) continue;
    const theirs = new Set(digestsOf(n));
    if (mine.every((d) => theirs.has(d))) return true;
  }
  return false;
}

/** What a backup keeps of its own of a key the change took away, as the person reads it: one row per key, never its value. */
function keptRows(found: readonly MirrorReplacement[]): StackReplacement[] {
  const out = new Map<string, StackReplacement>();
  for (const r of found) {
    const item: StackReplacement = { harnessId: r.harnessId, label: r.label, ...describeKey(r.file, r.key) };
    out.set(rowOf(item), item);
  }
  return [...out.values()];
}

/* ── What the person is told about the copy ─────────────────────────────── */

const LISTED_MAX = 5;

/** One entry as a sentence names it. */
function entryText(r: StackReplacement): string {
  switch (r.kind) {
    case "rule":
      return `rule ${r.text}`;
    case "folder":
      return `folder ${r.text}`;
    case "hook":
      return `hook ${r.text}`;
    case "skill":
      return `skill ${r.text}`;
    default:
      return r.text;
  }
}

function listOf(items: readonly string[]): string {
  const shown = items.slice(0, LISTED_MAX);
  const more = items.length - shown.length;
  const all = more > 0 ? [...shown, `${more} more`] : shown;
  return all.length <= 1 ? (all[0] ?? "") : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`;
}

/** Each account and its entries of `list`, as one clause each. */
function perAccount(list: readonly StackReplacement[], clause: (label: string, entries: string) => string): string {
  const accounts = new Map<string, { label: string; texts: string[] }>();
  for (const r of list) {
    const at = accounts.get(r.harnessId) ?? { label: r.label, texts: [] };
    at.texts.push(entryText(r));
    accounts.set(r.harnessId, at);
  }
  return listOf([...accounts.values()].map((a) => clause(a.label, listOf(a.texts))));
}

/** Each account and what it has of its own: "Backup has its own MCP server files". */
const byAccount = (list: readonly StackReplacement[], verb: string): string =>
  perAccount(list, (label, entries) => `${label} ${verb} its own ${entries}`);

/** What else the copy left on the stack's other accounts, besides what they kept of their own. */
export interface CopyLeft {
  /** Did not arrive, where the account has nothing of its own. */
  absent: StackReplacement[];
  /** The account's own entry again: the change took away what had replaced it, or undid the change that had. */
  givenBack: StackReplacement[];
  /** The account's own entry could not go back: its files are gone, or the saved one cannot be read. It has none now. */
  filesGone: StackReplacement[];
  unreadable: StackReplacement[];
  /** Still what an earlier copy wrote there, as in safe mode; `restorable` when Restore brings the account's own back. */
  stacks: (StackReplacement & { restorable?: boolean })[];
  /** Only the account's own part of the entry is still there: the stack's went. It counts as kept. */
  partly: StackReplacement[];
  /** As it was, and what of it is the account's own is not known (edited since a release that did not note the parts). */
  unsure: StackReplacement[];
  /** What the account had added to the stack's entry went with that: it is saved, and comes back with the stack's next one. */
  saved: StackReplacement[];
}

const emptyLeft = (): CopyLeft => ({ absent: [], givenBack: [], filesGone: [], unreadable: [], stacks: [], partly: [], unsure: [], saved: [] });

/** {@link CopyLeft} as sentences. */
function leftSentences(left: CopyLeft): string[] {
  const restorable = left.stacks.filter((r) => r.restorable === true);
  const say = (list: readonly StackReplacement[], clause: (label: string, entries: string) => string, then = "") =>
    (list.length === 0 ? [] : [`${perAccount(list, clause)}.${then}`]);
  return [
    ...say(left.partly, (label, entries) => `${label} kept only its own part of ${entries}`),
    ...say(left.absent, (label, entries) => `${label} did not get ${entries}`),
    ...say(left.givenBack, (label, entries) => `${label} has its own ${entries} back`),
    ...say(left.filesGone, (label, entries) => `${label} did not get its own ${entries} back, because the files are gone`),
    ...say(left.unreadable, (label, entries) => `${label} did not get its own ${entries} back, because the saved copy cannot be read`),
    ...say(left.saved, (label, entries) => `What ${label} had added to ${entries} means nothing alone: it is saved, and comes back with the stack’s next one`),
    ...say(left.unsure, (label, entries) => `${label} still has ${entries} as before, because Agetor cannot tell what of that is its own`),
    ...say(restorable, (label, entries) => `${label} still has the stack’s ${entries}`, " Restore brings its own back."),
    ...say(left.stacks.filter((r) => r.restorable !== true), (label, entries) => `${label} still has the stack’s ${entries}`),
  ];
}

/** What a change's copy did, for its sentences. */
export interface CopyNote {
  /** The first account's name, where the change was saved. */
  savedOn: string;
  /** The first account had the change already, and the copy brought it to these accounts now. */
  had?: { copiedTo: readonly string[]; /** These got something else only, over a value of their own. */ elseTo?: readonly string[] };
  /** The names of the accounts that did not get the change; empty: the stack's other accounts. */
  notCopiedTo: readonly string[];
  why?: "held" | "unknown" | "no-longer-first";
  kept?: readonly StackReplacement[];
  /** "held": what the copy would replace that could only be seen once the change was made, so nobody was asked about it. */
  unasked?: readonly StackReplacement[];
  /** What else the copy left there. */
  left?: CopyLeft;
}

const beginning = (o: CopyNote): string => {
  if (!o.had) return `Saved on ${o.savedOn}.`;
  const { copiedTo, elseTo = [] } = o.had;
  return [
    `${o.savedOn} had this already.`,
    ...(copiedTo.length > 0 ? [`It was copied to ${listOf(copiedTo)} now.`] : []),
    ...(elseTo.length > 0 ? [`Other settings were copied to ${listOf(elseTo)} now, over ${elseTo.length === 1 ? "its" : "their"} own.`] : []),
  ].join(" ");
};

/** What the copy kept and left on the accounts it went to. */
const keptSentences = (kept: readonly StackReplacement[], left: CopyLeft): string[] => [
  ...(kept.length > 0
    ? [`${byAccount(kept, "kept")}: the copy left ${kept.length === 1 ? "it" : "them"} as ${kept.length === 1 ? "it was" : "they were"}.`]
    : []),
  ...leftSentences(left),
];

/**
 * The sentence for a change the stack's other accounts did not all get, as the rules and hooks note says it in the window: where
 * it was saved, who did not get it, and what each kept. One helper for every change made through `AccountWrite`.
 */
export function copyNote(o: CopyNote): string {
  const to = o.notCopiedTo.length > 0 ? listOf([...o.notCopiedTo]) : "the stack’s other accounts";
  const kept = o.kept ?? [];
  const unasked = o.unasked ?? [];
  const them = (list: readonly unknown[]) => (list.length === 1 ? "it" : "them");
  switch (o.why) {
    case "held": {
      const why = [
        ...(kept.length > 0 ? [`${byAccount(kept, "has")} and nobody agreed to replace ${them(kept)}`] : []),
        ...(unasked.length > 0 ? [`${byAccount(unasked, "has")}, which Agetor could only see once the change was made, so nobody was asked`] : []),
      ];
      return `${beginning(o)} It was not copied to ${to}, because ${why.join(", and ")}.`;
    }
    case "unknown":
      return `${beginning(o)} It was not copied to ${to}, because Agetor could not tell what the copy would replace there.`;
    case "no-longer-first":
      return `Saved on ${o.savedOn}, which is no longer the stack’s first account: the next copy to it may undo this change.`;
    default: {
      const rest = keptSentences(kept, o.left ?? emptyLeft());
      // Somebody who got nothing at all is said to have, whatever else the copy did.
      const nobodyNamed = o.notCopiedTo.length === 0 && rest.length === 0 && !(o.had && o.had.copiedTo.length + (o.had.elseTo ?? []).length > 0);
      return [beginning(o), ...(o.notCopiedTo.length > 0 || nobodyNamed ? [`It was not copied to ${to}.`] : []), ...rest].join(" ");
    }
  }
}

interface AfterGate {
  /** What the copy would replace that this request did not accept: its accounts are left out of the copy. */
  asked: StackReplacement[];
  /** As `asked`, and nobody could have been asked about it before the change. */
  unasked: StackReplacement[];
  /** What an account keeps of its own because there was nothing new to put in its place (`unchanged`): it is left out too. */
  spared: StackReplacement[];
  /** What a backup keeps of a key the change took away, which the copy leaves as it is: its own, or still what an earlier copy wrote. */
  kept: StackReplacement[];
  stacks: CopyLeft["stacks"];
  /** The merged keys the change touched, for each other account, with the parts the first account has no more and what they held. */
  took: { harnessId: string; file: string; key: string; parts: Map<string, string> }[];
  /** The first account's merged files after the change, as the gate reads them for each other account. */
  now: MirrorGateDocs;
}

const nothingFound: AfterGate = { asked: [], unasked: [], spared: [], kept: [], stacks: [], took: [], now: new Map() };

/** The value of a merged key (`permissions`, `env.X`) in a document. A name can have dots; a name in a list is there or not. */
function valueAt(at: unknown, key: string): unknown {
  if (Array.isArray(at)) return at.includes(key) ? true : undefined;
  if (!isObj(at)) return undefined;
  if (Object.hasOwn(at, key)) return at[key];
  for (const name of Object.keys(at)) {
    const value = key.startsWith(`${name}.`) ? valueAt(at[name], key.slice(name.length + 1)) : undefined;
    if (value !== undefined) return value;
  }
  return undefined;
}

/** What each part of a value holds, by its names; a list is one part. Empty for no value. */
function partsOf(value: unknown, at: readonly string[] = [], out = new Map<string, string>()): Map<string, string> {
  if (isObj(value) && Object.keys(value).length > 0) for (const name of Object.keys(value)) partsOf(value[name], [...at, name], out);
  else if (value !== undefined) out.set(JSON.stringify(at), canonical(value));
  return out;
}

/**
 * What a copy did to what an account has of its own under a key, from its value before and after the copy and the first account's
 * (`stacks`): `back`, some of it was not there before; `same`, nothing changed; `less`, only the stack's part went; `none`, it has
 * nothing the stack does not have. Null when it has no value now, or when that is not known.
 */
function ownAfterCopy(before: unknown, after: unknown, stacks: unknown): "back" | "same" | "less" | "none" | null {
  if (after === undefined) return null;
  const [was, is, theirs] = [partsOf(before), partsOf(after), partsOf(stacks)];
  const mine = [...is].filter(([part, value]) => theirs.get(part) !== value);
  if (mine.length === 0) return "none";
  if (mine.some(([part, value]) => was.get(part) !== value)) return "back";
  return canonical(before) === canonical(after) ? "same" : "less";
}

/** `AfterGate.took`, from the first account's files before and after the change. */
function takenAway(before: MirrorGateDocs, now: MirrorGateDocs): AfterGate["took"] {
  return [...now].flatMap(([id, after]) => {
    const doc = before.get(id) ?? {};
    const [harnessId, file] = id.split("\0") as [string, string];
    return changedMergedKeys(file, doc, after).map((key) => {
      const has = partsOf(valueAt(after, key));
      return { harnessId, file, key, parts: new Map([...partsOf(valueAt(doc, key))].filter(([part]) => !has.has(part))) };
    });
  });
}

/** A part of a merged file, an entry or a folder the copy left out (`MirrorResult.leftOut`), as the person reads it. */
function leftOutEntry(rel: string): Omit<StackReplacement, "harnessId" | "label"> {
  const colon = rel.indexOf(":");
  if (colon > 0) return describeKey(rel.slice(0, colon), rel.slice(colon + 1));
  if (rel.startsWith("skills/")) return { kind: "skill", text: rel.slice("skills/".length) };
  return { kind: "setting", text: rel.startsWith("plugins/") ? "the plugins’ files" : rel };
}

/**
 * The accounts among `harnessIds` that have an own `permissions` or `hooks` saved away since the copy replaced it, with an entry
 * in it the stack does not have (`now`, the first account's value). They are not in force there, and only Restore, or the stack
 * having nothing under the key, brings them back.
 */
export async function savedOwn(harnessIds: readonly string[], key: "permissions" | "hooks", now: unknown): Promise<string[]> {
  const out: string[] = [];
  for (const harnessId of harnessIds) {
    const row = await mirrorProvenance.get(harnessId, "settings.json", key);
    if (!row?.preexisted || !row.backupRef || isUnownedRow(row)) continue;
    const saved = await readKeyBackups(harnessId, "settings.json");
    if (Object.hasOwn(saved, key) && entriesOf({ harnessId, label: "", file: "settings.json", key, own: saved[key], next: now, before: null }).length > 0) out.push(harnessId);
  }
  return out;
}

/* ── The account write ──────────────────────────────────────────────────── */

/** A stack as a gate's question is about it: a stack reordered, given a member or switched to safe mode since is another one. */
const stackKey = (stack: HarnessStack): string =>
  [stack.id, stack.mirrorMode, ...stack.members.map((m) => m.harnessId)].join("\0");

const labelIn = (stack: HarnessStack, harnessId: string): string => stack.members.find((m) => m.harnessId === harnessId)?.label ?? harnessId;

/** What is logged of an error: its kind and code. Its text can hold a piece of the file it is about, and that can hold a secret. */
const kindOf = (e: unknown): string => {
  const code = (e as { code?: unknown } | null)?.code;
  return `${e instanceof Error ? e.name : "unknown error"}${typeof code === "string" ? ` ${code}` : ""}`;
};

/** The tail of the changes queued for each account that is written ({@link inTurnOf}). */
const changeTails = new Map<string, Promise<void>>();

/**
 * One change of an account and its copy at a time, in the order they were asked for. The copy cannot run under the account's lock (it
 * takes the lock of every account it writes, and the first account can share a folder with one of them), so without this a later
 * change could land between a change and its copy: that copy would bring both, and say of the first what is true of the second.
 */
function inTurnOf<T>(writeAccount: string, work: () => Promise<T>): Promise<T> {
  const run = (changeTails.get(writeAccount) ?? Promise.resolve()).then(work);
  const tail = run.then(() => undefined, () => undefined);
  changeTails.set(writeAccount, tail);
  void tail.then(() => {
    if (changeTails.get(writeAccount) === tail) changeTails.delete(writeAccount);
  });
  return run;
}

export function makeAccountWrite(overrides: Partial<AccountWriteDeps> = {}): AccountWrite {
  const deps: AccountWriteDeps = { ...realDeps, ...overrides };

  /** An account's name for a sentence, or its id when it cannot be read. */
  const nameOf = async (harnessId: string): Promise<string> => (await deps.getHarness(harnessId).catch(() => null))?.label ?? harnessId;

  /** Whether the account has anything at `rel` (an entry or file the copy left out); not when Agetor cannot tell. */
  async function holds(harnessId: string, rel: string): Promise<boolean> {
    const harness = await deps.getHarness(harnessId).catch(() => null);
    if (!harness) return false;
    const base = rel === ".claude.json" ? claudeJsonDirFor(harness) : claudeConfigDirFor(harness);
    return (await deps.lexists(path.join(base, ...rel.split("/")))) === true;
  }

  /** An account's merged files as they are (none: `{}`), by name; null for one that cannot be read. */
  async function docsOf(harnessId: string, files: Iterable<string>): Promise<Map<string, Json | null>> {
    const harness = await deps.getHarness(harnessId).catch(() => null);
    return new Map([...files].map((file): [string, Json | null] => {
      if (!harness) return [file, null];
      try {
        const doc: unknown = JSON.parse(deps.readText(path.join(file === ".claude.json" ? claudeJsonDirFor(harness) : claudeConfigDirFor(harness), file)));
        return [file, isObj(doc) ? doc : null];
      } catch (e) {
        return [file, (e as NodeJS.ErrnoException).code === "ENOENT" ? {} : null];
      }
    }));
  }

  /** The copy to all of `others`, or to those of `to` one by one when somebody is left out. An account it fails for is left out whole. */
  async function mirrorTo(stack: HarnessStack, others: readonly string[], to: readonly string[], opts: CopyRun): Promise<MirrorResult & Required<Pick<MirrorResult, "leftOut">>> {
    const runs = to.length === others.length ? [{ of: others, opts }] : to.map((id) => ({ of: [id], opts: { ...opts, targetHarnessId: id } }));
    const all: Required<MirrorResult> = { copied: [], warnings: [], leftOut: [], fates: [], replaced: [] };
    for (const run of runs) {
      const none = run.of.map((harnessId) => ({ harnessId, rel: null }));
      try {
        const one = await deps.mirror(stack, run.opts);
        all.copied.push(...one.copied);
        all.warnings.push(...one.warnings);
        // A mirror that does not say what it left out: its warnings then count.
        all.leftOut.push(...(one.leftOut ?? (one.warnings.length > 0 ? none : [])));
        all.fates.push(...(one.fates ?? []));
        all.replaced.push(...(one.replaced ?? []));
      } catch (e) {
        // The change is stored, so a copy that fails never turns into "your change failed". Nothing repeats it by itself: the next
        // copy of the same files makes it good (another change of them, the stack's Save, a swap), and the answer says who lacks it.
        all.warnings.push(`the copy failed: ${kindOf(e)}`);
        console.warn(`[agetor:claude-ext] copying a change to the other accounts of a stack failed: ${kindOf(e)}`);
        all.leftOut.push(...none);
      }
    }
    return all;
  }

  /** What the copy after a change goes by. */
  interface Copy {
    writeAccount: string;
    /** What it brings; everything when undefined. */
    only: readonly string[] | undefined;
    /**
     * What the copy may leave out that says the change did not reach an account (a file the change wrote, a key of one it
     * changed: `leftOutKey`); null counts everything. A backup's own skill folder, or a key a backup edited that the first
     * account dropped long ago, is left out at every copy and says nothing about this change. A whole account left out always
     * counts, and so does a plugin or marketplace switched on by the copied settings that a backup could not be given.
     */
    counted: ReadonlySet<string> | null;
    /** What the gate after the change found. */
    after: AfterGate;
    /** The account was a stack's first when the change was made, for a stack that cannot be read now. */
    stacked: boolean;
    /** The first account had the change already. */
    had: boolean;
    giveBack: readonly ReplacedOriginal[] | undefined;
    settled: AccountWriteOptions["settled"];
  }

  /** The copy to `writeAccount`'s stack. Never throws. */
  async function copyToStack({ writeAccount, only, counted, after, stacked, had, giveBack, settled }: Copy): Promise<CopyOutcome> {
    let stack: HarnessStack | null;
    try {
      // Read again: the stack can have been edited or removed while the change ran, and its mode says what may be copied.
      stack = await deps.stackOf(writeAccount);
    } catch (e) {
      console.warn(`[agetor:claude-ext] copying a change to the other accounts of a stack failed: ${kindOf(e)}`);
      // The stack could not be read: whether anything was copied is not known, and the answer says so.
      return stacked
        ? { copied: false, stacked: true, kept: [], note: copyNote({ savedOn: await nameOf(writeAccount), notCopiedTo: [], why: "unknown" }) }
        : { copied: false, stacked: false, kept: [] };
    }
    // Nobody to copy to: also when the stack was deleted while the change ran, and then nobody is in `reached`.
    if (!stack || stack.members.length < 2) return { copied: true, stacked: false, kept: [] };
    const here = stack;
    const savedOn = labelIn(here, writeAccount);
    // The account is a backup now: the next copy replaces what was just changed on it.
    if (here.members[0]?.harnessId !== writeAccount) {
      return { copied: false, stacked: true, kept: [], note: copyNote({ savedOn, notCopiedTo: [], why: "no-longer-first" }) };
    }
    const others = here.members.map((m) => m.harnessId).filter((id) => id !== writeAccount);
    const unaccepted = [...after.asked, ...after.unasked];
    const among = (list: readonly StackReplacement[]) => others.filter((id) => list.some((r) => r.harnessId === id));
    const held = among(unaccepted);
    const out = new Set([...held, ...among(after.spared)]);
    // The mirror says that an account has its own entry again also when it never lost it, and does not name one that was the same
    // as the stack's all along. The accounts' files, before and after the copy, tell which it was.
    const keyed = [...(counted ?? [])].filter((rel) => rel.includes(":")).map((rel) => ({ file: rel.slice(0, rel.indexOf(":")), key: rel.slice(rel.indexOf(":") + 1) }));
    // They are read in the account's own turn: what another copy or change did there while this one waited is not its doing. Every
    // merged file the copy can write counts, not only those the change is about: the plugin registries come with a switch.
    const files = new Set<string>([
      ...[...keyed, ...(giveBack ?? [])].map((t) => t.file),
      ...PREDICTED_FILES.filter((file) => !only || file.startsWith("plugins/") || only.includes(file)),
    ]);
    const [filesBefore, filesAfter] = [new Map<string, Map<string, Json | null>>(), new Map<string, Map<string, Json | null>>()];
    const around = async (id: string, when: "before" | "after") => void (when === "before" ? filesBefore : filesAfter).set(id, await docsOf(id, files));
    const { copied: brought, warnings, leftOut, fates = [], replaced = [] } = await mirrorTo(here, others, others.filter((id) => !out.has(id)), {
      ...(only ? { only } : {}), ...(giveBack && giveBack.length > 0 ? { giveBack } : {}), around,
    });
    const ownOf = (harnessId: string, file: string, key: string) => {
      const [before, then, stacks] = [filesBefore.get(harnessId)?.get(file), filesAfter.get(harnessId)?.get(file), after.now.get(`${harnessId}\0${file}`)];
      return before && then && stacks ? ownAfterCopy(valueAt(before, key), valueAt(then, key), valueAt(stacks, key)) : null;
    };
    if (warnings.length > 0) {
      // Not the warnings themselves: one can quote the file it is about.
      const names = leftOut.map((l) => `${l.harnessId}: ${l.rel ?? "everything"}`);
      console.warn(`[agetor:claude-ext] copying a change to the other accounts of a stack: ${warnings.length} warning(s)${names.length > 0 ? `; left out: ${names.join(", ")}` : ""}`);
    }
    const fateOf = new Map(fates.map((f) => [`${f.harnessId}\0${f.rel}`, f] as const));
    const whole = new Set<string>();
    const kept = new Map<string, StackReplacement>();
    const left = emptyLeft();
    /** Who did not get the change. Not an account that only lacks a switch of something else the copied settings have. */
    const without = new Set<string>(out);
    const caller = new Set((settled ?? []).map((r) => rowOf(r as StackReplacement)));
    const keep = (r: StackReplacement) => void (caller.has(rowOf(r)) || kept.set(rowOf(r), r));
    const add = (list: StackReplacement[], r: StackReplacement) => {
      if (!caller.has(rowOf(r)) && !list.some((x) => rowOf(x) === rowOf(r))) list.push(r);
    };
    const entry = (m: { harnessId: string; rel: string }): StackReplacement => ({ harnessId: m.harnessId, label: labelIn(here, m.harnessId), ...leftOutEntry(m.rel) });
    /** A key the account has something of its own under, or may have (`unsure`). */
    const leave = (r: StackReplacement, rel: string, unsure = false) => {
      const colon = rel.indexOf(":");
      const own = ownOf(r.harnessId, rel.slice(0, colon), rel.slice(colon + 1));
      if (own === "back") return add(left.givenBack, r);
      if (!caller.has(rowOf(r))) without.add(r.harnessId);
      if (own === "less") add(left.partly, r);
      else if (unsure) add(left.unsure, r);
      else keep(r);
    };
    for (const { harnessId, rel } of leftOut) {
      if (rel === null) {
        whole.add(harnessId);
        without.add(harnessId);
        continue;
      }
      const fate = fateOf.get(`${harnessId}\0${rel}`);
      const became = fate?.fate;
      // A kept own server switch is named by the account's own switch; what the change is about is the first account's opposite
      // one, which it did not get.
      const counts = counted === null || counted.has(rel) || (fate?.insteadOf !== undefined && counted.has(fate.insteadOf));
      // A key with fate `absent` or `kept` is a switch or a declaration the copied settings have and that account did not get,
      // whatever the change is about. One that a copy with `keepOwn` left (`own`, `unsure`) says nothing of another change: like a
      // kept entry with no fate, it is skipped (R6-M1).
      if (!counts && !((became === "absent" || became === "kept") && rel.includes(":"))) continue;
      const r = entry({ harnessId, rel });
      if (became === undefined && rel.includes(":")) {
        leave(r, rel, after.stacks.some((x) => rowOf(x) === rowOf(r)));
        continue;
      }
      // Left in place of what the change is about (`own`, `unsure`), or not brought: that account did not get it.
      if (counts && !caller.has(rowOf(r))) without.add(harnessId);
      // The mirror says nothing of an entry or file it could not bring. Only what is there can have been kept.
      if (became === "absent" || (became === undefined && !(await holds(harnessId, rel)))) add(left.absent, r);
      // Of an `unsure` entry what is the account's own is not known, so it is not called its own.
      else if (became === "unsure") add(left.unsure, r);
      else keep(r);
    }
    // What this copy gave back, or could not, is said whoever took the key away: it happens once.
    for (const f of fates) {
      if (f.fate === "given-back") {
        const colon = f.rel.indexOf(":");
        const own = ownOf(f.harnessId, f.rel.slice(0, colon), f.rel.slice(colon + 1));
        // Its own is what the stack has too: there is nothing to tell it from.
        if (own === "none") continue;
        if (own === null) add(left.givenBack, entry(f));
        else leave(entry(f), f.rel);
      } else if (f.fate === "saved") add(left.saved, entry(f));
      else if (f.fate === "files-gone") add(left.filesGone, entry(f));
      else if (f.fate === "unreadable") add(left.unreadable, entry(f));
    }
    // What the copy did is said of an entry before what the gate expected of it.
    const said = (r: StackReplacement) =>
      [...kept.values(), ...left.givenBack, ...left.filesGone, ...left.unreadable, ...left.saved, ...left.partly, ...left.unsure].some((x) => rowOf(x) === rowOf(r));
    for (const r of after.spared) keep(r);
    for (const [list, put] of [[after.kept, keep], [after.stacks, (r: StackReplacement) => add(left.stacks, r)]] as const) {
      for (const r of list) {
        if (said(r)) continue;
        put(r);
        if (!caller.has(rowOf(r))) without.add(r.harnessId);
      }
    }
    // A part the change took away that an account still has, and nobody named: it had set the same itself.
    for (const { harnessId, file, key, parts } of after.took) {
      // Safe mode leaves these alone, so a part of one can just as well be what an earlier copy wrote.
      if (here.mirrorMode === "safe" && SAFE_MODE_EXCLUDED_SETTINGS_KEYS.includes(key) && valueAt(after.now.get(`${harnessId}\0${file}`), key) !== undefined) continue;
      const rel = leftOutKey(file, key);
      const r = entry({ harnessId, rel });
      if (whole.has(harnessId) || said(r) || left.stacks.some((x) => rowOf(x) === rowOf(r))) continue;
      const has = partsOf(valueAt(filesAfter.get(harnessId)?.get(file), key));
      if ([...parts].some(([part, value]) => has.get(part) === value)) leave(r, rel);
    }

    /** Something else than a merged file that the change named itself: a skill, or the files of a plugin, whole or in part. */
    const named = (file: string) => !files.has(file) && [...(counted ?? [])].some((rel) => !rel.includes(":") && !files.has(rel) && (file === rel || file.startsWith(`${rel}/`)));
    /**
     * Whether the copy changed on an account what the change is about. When that is known by its keys, only those count, and what
     * the change named besides: a copy also brings what the other settings need (the files of a plugin the account lacked).
     */
    const gotNow = (id: string): boolean => brought.some((item) => {
      if (!item.startsWith(`${id}:`)) return false;
      const file = item.slice(id.length + 1);
      const mine = keyed.filter((k) => k.file === file);
      const [before, then] = [filesBefore.get(id)?.get(file), filesAfter.get(id)?.get(file)];
      if (mine.length === 0) return keyed.length === 0 || named(file);
      return !before || !then || mine.some(({ key }) => !isDeepStrictEqual(valueAt(before, key), valueAt(then, key)));
    });
    // An account that kept its own entry of what the change is about did not get it, whatever else the copy wrote there.
    const wrote = others.filter((id) => gotNow(id) && !without.has(id));
    const copied = held.length === 0 && whole.size === 0 && kept.size === 0
      && [left.absent, left.stacks, left.partly, left.unsure].every((list) => list.length === 0);
    // `replaced` also names a value that was the same all along: the files tell which were really replaced.
    const overwrote = others.filter((id) => replaced.some((r) => {
      if (r.harnessId !== id) return false;
      const [before, then] = [filesBefore.get(id)?.get(r.file), filesAfter.get(id)?.get(r.file)];
      return before && then ? !isDeepStrictEqual(valueAt(before, r.key), valueAt(then, r.key)) : brought.includes(`${id}:${r.file}`);
    }));
    const told = leftSentences(left).length > 0 || (had && wrote.length + overwrote.length > 0);
    const reached = others.filter((id) => !without.has(id));
    // Every account had it already: nothing was changed, and there is nothing to say of a copy.
    if (had && copied && !told) return { copied: true, stacked: false, kept: [], reached };
    const labels = (ids: Iterable<string>) => [...ids].map((id) => labelIn(here, id));
    const start = { savedOn, ...(had ? { had: { copiedTo: labels(wrote), elseTo: labels(overwrote.filter((id) => !wrote.includes(id))) } } : {}) };
    const rest = { notCopiedTo: labels(whole), kept: [...kept.values()], left };
    const note = held.length === 0
      ? copyNote({ ...start, ...rest })
      : [
        copyNote({ ...start, notCopiedTo: labels(held), why: "held", kept: after.asked, unasked: after.unasked }),
        ...(whole.size > 0 ? [`It was not copied to ${listOf(rest.notCopiedTo)} either.`] : []),
        ...keptSentences(rest.kept, left),
      ].join(" ");
    return {
      copied, stacked: true, kept: [...unaccepted, ...kept.values(), ...left.partly],
      ...(copied && !told ? {} : { note }),
      ...(reached.length === 0 ? {} : { reached }),
      ...(wrote.length > 0 ? { wrote } : {}),
      ...(overwrote.length > 0 ? { overwrote } : {}),
      ...(replaced.length > 0 ? { replaced } : {}),
    };
  }

  /** The key a gate's answer is kept under in a request (`Asking.checked`). */
  const gateKey = (stack: HarnessStack, only: readonly string[] | undefined, identity: string): string =>
    `${stackKey(stack)}\0${only === undefined ? "*" : [...only].sort().join("\u0001")}\0${identity}`;

  /**
   * The gate: throws `ext-stack-replaces` unless the request accepted what the copy after a change would replace. Returns the
   * first account's files as it read them, for the gate after the change; null when the account is in no stack. A gate of the
   * same stack, copy and prediction that already passed in this request (`check`) is not run again: its files and keys are used.
   * `record`: keep this gate's answer for the request.
   */
  async function gate(
    harnessId: string, edit: PredictedChange | undefined, keys: Set<string>, only: readonly string[] | undefined, identity: string, record: boolean,
    giveBack?: readonly ReplacedOriginal[],
  ): Promise<MirrorGateDocs | null> {
    const stack = await deps.stackOf(harnessId);
    if (!stack || stack.members.length < 2) return null;
    const at = request();
    const key = gateKey(stack, only, identity);
    const checked = at?.checked.get(key);
    if (checked) {
      for (const k of checked.keys) keys.add(k);
      return checked.seen;
    }
    if (at) at.gated = true;
    const seen: MirrorGateDocs = new Map();
    let found: MirrorReplacement[];
    try {
      found = await deps.replacements(stack, { ...(edit ? { edit: notingKeys(edit, keys) } : {}), ...(only ? { only } : {}), ...(giveBack ? { giveBack } : {}), seen });
    } catch (e) {
      // Unknown is never "nothing would be lost".
      console.warn(`[agetor:claude-ext] could not work out what copying a change would replace: ${kindOf(e)}`);
      throw new ExtError("ext-changed", "Agetor could not tell what copying this change to the other accounts of the stack would replace. Nothing was changed; try again.");
    }
    requireAccepted(describeReplacements(found));
    if (record) at?.checked.set(key, { seen, keys: [...keys] });
    return seen;
  }

  /**
   * The gate again, after the change, on the first account's files as they are now and under its lock: an account with an entry
   * the copy would replace that this request did not accept (a prediction that missed, or a key nobody predicted) is left out of
   * the copy, and the entry is named. It asks nothing: the change is made. A gate that cannot tell stops the copy for every
   * account (`stopped`). Adds to `keys` the keys the change touched, as the two runs read them. `spare`: there was nothing newer.
   */
  async function afterGate(writeAccount: string, before: MirrorGateDocs, only: readonly string[] | undefined, keys: Set<string>, spare: boolean, giveBack?: readonly ReplacedOriginal[])
    : Promise<AfterGate & { stopped?: CopyOutcome }> {
    let stack: HarnessStack | null = null;
    try {
      stack = await deps.stackOf(writeAccount);
      // No copy follows, or it is refused for another reason (`copyToStack`).
      if (!stack || stack.members.length < 2 || stack.members[0]?.harnessId !== writeAccount) return nothingFound;
      const now: MirrorGateDocs = new Map();
      const keptFound: MirrorReplacement[] = [];
      const found = await deps.replacements(stack, { ...(only ? { only } : {}), ...(giveBack ? { giveBack } : {}), before, seen: now, kept: keptFound });
      for (const k of changedGateKeys(before, now)) keys.add(k);
      const at = request();
      const named = [...(at?.named.values() ?? [])];
      const lost = describeReplacements(found);
      const left = spare ? lost : lost.filter((r) => !coveredBy(r, named, at?.accepted ?? new Set()));
      const stacks = [true, false].flatMap((restorable) =>
        keptRows(keptFound.filter((k) => k.stacks?.restorable === restorable)).map((r) => ({ ...r, restorable })));
      // An account that is left out keeps everything: only why is said of it.
      const goes = (r: StackReplacement) => !left.some((l) => l.harnessId === r.harnessId);
      return {
        asked: spare ? [] : left.filter((r) => coveredBy(r, named)),
        unasked: spare ? [] : left.filter((r) => !coveredBy(r, named)),
        spared: spare ? left : [],
        kept: keptRows(keptFound.filter((k) => k.stacks === undefined)).filter(goes),
        stacks: stacks.filter(goes),
        took: takenAway(before, now),
        now,
      };
    } catch (e) {
      console.warn(`[agetor:claude-ext] could not work out what copying a change would replace: ${kindOf(e)}`);
      const notCopiedTo = stack ? stack.members.filter((m) => m.harnessId !== writeAccount).map((m) => m.label) : [];
      const savedOn = stack ? labelIn(stack, writeAccount) : await nameOf(writeAccount);
      return { ...nothingFound, stopped: { copied: false, stacked: true, kept: [], note: copyNote({ savedOn, notCopiedTo, why: "unknown" }) } };
    }
  }

  async function resolve(harnessId: string): Promise<Harness> {
    const harness = await deps.getHarness(harnessId);
    if (!harness) throw new ExtError("not-found", "That account no longer exists");
    return harness;
  }

  /** `fn` must not write to the account through this function again: the lock, and the account's turn, would wait for themselves. */
  async function withCopy<T>(harnessId: string, fn: (ctx: Ctx) => Promise<T>, opts: AccountWriteOptions = {}): Promise<{ result: T } & CopyOutcome> {
    const harness = await resolve(harnessId);
    const change = settingsChange();
    const edits = editsOf(change, opts.predict);
    const only = onlyOf(edits, opts.touched);
    const identity = `${identityOf(opts.predict)}:${identityOf(change)}`;
    const place = async (): Promise<ExtStackView> =>
      viewOf(await deps.stackOf(harness.id)) ?? { writeAccount: harness.id, members: [harness.id], mirrorsSettings: true };

    // The keys the change touches, as the gates find them (`leftOutKey`). When they found none, no key left out counts.
    const keys = new Set<string>();
    /** The change on `writeAccount` and its copy; null when that is not the account to write any more. */
    const changeAndCopy = async (writeAccount: string): Promise<({ result: T } & CopyOutcome) | null> => {
      const done = await deps.withLock(writeAccount, async () => {
        // A change or a mirror can have been in front of this one for minutes, and the stack edited meanwhile.
        const here = await place();
        if (here.writeAccount !== writeAccount) return null;
        // Nothing of the account's changes: there is nothing to ask about, and nothing to copy.
        if (only?.length === 0) return { result: await fn(here), before: null, after: nothingFound };
        await opts.refuses?.(here);
        keys.clear();
        const before = await gate(writeAccount, edits, keys, only, identity, !edits, opts.giveBack);
        const result = await fn(here);
        if (!before) return { result, before, after: nothingFound };
        const { stopped, ...after } = await afterGate(writeAccount, before, only, keys, opts.unchanged?.() === "nothing-newer", opts.giveBack);
        return { result, before, after, stopped };
      });
      if (!done) return null;
      if (only?.length === 0) return { result: done.result, copied: true, stacked: false, kept: [] };
      if (done.stopped) return { result: done.result, ...done.stopped };
      const copy = await copyToStack({
        writeAccount, only, after: done.after, stacked: done.before !== null, had: (opts.unchanged?.() ?? false) !== false,
        counted: only ? new Set([...only, ...keys, ...(opts.touched ?? [])]) : null,
        giveBack: opts.giveBack, settled: opts.settled,
      });
      return { result: done.result, ...copy };
    };
    for (;;) {
      const { writeAccount } = await place();
      const done = await inTurnOf(writeAccount, () => changeAndCopy(writeAccount));
      if (done) return done;
    }
  }

  const write = async <T>(harnessId: string, fn: (ctx: Ctx) => Promise<T>, opts?: AccountWriteOptions): Promise<T> =>
    (await withCopy(harnessId, fn, opts)).result;
  return Object.assign(write, {
    withCopy,
    async check(harnessId: string, opts: AccountWriteOptions = {}): Promise<void> {
      const edits = editsOf(undefined, opts.predict);
      const only = onlyOf(edits, opts.touched);
      if (only?.length === 0) return;
      await gate((await resolve(harnessId)).id, edits, new Set(), only, `${identityOf(opts.predict)}:`, true);
    },
  });
}
