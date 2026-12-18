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
 * entry nobody accepted holds the copy for the whole stack (`CopyOutcome`). The copy brings only what the change touched, with the
 * records and files of the plugins and marketplaces that switches on, and the gate asks only about that.
 *
 * A key the change took away goes from the other accounts too: one whose own entry the copy had replaced gets that back, one that
 * changed it since keeps it, and the answer names both. An undo gets back what the change's copy replaced also where the first
 * account keeps a value (`CopyOutcome.replaced`, `AccountWriteOptions.giveBack`).
 *
 * The change is stored whatever becomes of its copy. What a copy did not bring is in the answer, and stays missing until a copy
 * of the same files succeeds: another change of them, the stack's Save, or a swap to that account.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { redactHookConfig, type ExtStackView, type StackReplacement } from "../../shared/claude-ext.ts";
import type { Harness, HarnessStack } from "../../shared/types.ts";
import { harnesses } from "../db-async.ts";
import {
  changedGateKeys,
  changedMergedKeys,
  leftOutKey,
  mirrorReplacements,
  mirrorStack,
  withAccountConfigLock,
  type MirrorGateDocs,
  type MirrorFate,
  type MirrorReplacement,
  type MirrorResult,
  type ReplacedOriginal,
} from "../harness-mirror.ts";
import { harnessStacks } from "../harness-stacks.ts";
import { hookText } from "./hooks.ts";
import { ExtError, type AccountWrite, type AccountWriteOptions, type CopyOutcome, type PredictedChange } from "./types.ts";

type Json = Record<string, unknown>;
type Ctx = { writeAccount: string; members: string[]; mirrorsSettings: boolean };

export interface AccountWriteDeps {
  /** `harnesses.getByIdOrKind`. */
  getHarness(id: string): Promise<Harness | null | undefined>;
  /** `harnessStacks.getByMember`, by the account's own id. */
  stackOf(harnessId: string): Promise<HarnessStack | null>;
  /** The queue of one account that every mirror write and Restore of it also runs in. It cannot be re-entered. */
  withLock: typeof withAccountConfigLock;
  /**
   * Copies the first account over every other one; `only` what a change touched, `giveBack` what an undo returns
   * (`MirrorOptions`). Takes the lock of each account it writes.
   */
  mirror(stack: HarnessStack, opts?: { only?: readonly string[]; giveBack?: readonly ReplacedOriginal[] }): Promise<MirrorResult>;
  /** What that copy would replace that the other accounts have of their own (`mirrorReplacements`). Reads only, takes no lock. */
  replacements(stack: HarnessStack, gate?: GateRun): Promise<MirrorReplacement[]>;
}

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
  mirror: (stack, opts = {}) => mirrorStack(stack, opts),
  replacements: (stack, gate = {}) => mirrorReplacements(stack, gate),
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
}

const emptyLeft = (): CopyLeft => ({ absent: [], givenBack: [], filesGone: [], unreadable: [], stacks: [] });

/** {@link CopyLeft} as sentences. */
function leftSentences(left: CopyLeft): string[] {
  const restorable = left.stacks.filter((r) => r.restorable === true);
  const say = (list: readonly StackReplacement[], clause: (label: string, entries: string) => string, then = "") =>
    (list.length === 0 ? [] : [`${perAccount(list, clause)}.${then}`]);
  return [
    ...say(left.absent, (label, entries) => `${label} did not get ${entries}`),
    ...say(left.givenBack, (label, entries) => `${label} has its own ${entries} back`),
    ...say(left.filesGone, (label, entries) => `${label} did not get its own ${entries} back, because the files are gone`),
    ...say(left.unreadable, (label, entries) => `${label} did not get its own ${entries} back, because the saved copy cannot be read`),
    ...say(restorable, (label, entries) => `${label} still has the stack’s ${entries}`, " Restore brings its own back."),
    ...say(left.stacks.filter((r) => r.restorable !== true), (label, entries) => `${label} still has the stack’s ${entries}`),
  ];
}

/**
 * The sentence for a change the stack's other accounts did not all get, as the rules and hooks note says it in the window: where
 * it was saved, who did not get it, and what each kept. One helper for every change made through `AccountWrite`.
 */
export function copyNote(o: {
  /** The first account's name, where the change was saved. */
  savedOn: string;
  /** The names of the accounts that did not get the change; empty: the stack's other accounts. */
  notCopiedTo: readonly string[];
  why?: "held" | "unknown" | "no-longer-first";
  kept?: readonly StackReplacement[];
  /** "held": what the copy would replace that could only be seen once the change was made, so nobody was asked about it. */
  unasked?: readonly StackReplacement[];
  /** What else the copy left there. */
  left?: CopyLeft;
}): string {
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
      return `Saved on ${o.savedOn}. It was not copied to ${to}, because ${why.join(", and ")}.`;
    }
    case "unknown":
      return `Saved on ${o.savedOn}. It was not copied to ${to}, because Agetor could not tell what the copy would replace there.`;
    case "no-longer-first":
      return `Saved on ${o.savedOn}, which is no longer the stack’s first account: the next copy to it may undo this change.`;
    default: {
      const left = leftSentences(o.left ?? emptyLeft());
      return [
        `Saved on ${o.savedOn}.`,
        // Somebody who got nothing at all is said to have, whatever else the copy did.
        ...(o.notCopiedTo.length > 0 || (kept.length === 0 && left.length === 0) ? [`It was not copied to ${to}.`] : []),
        ...(kept.length > 0
          ? [`${byAccount(kept, "kept")}: the copy left ${kept.length === 1 ? "it" : "them"} as ${kept.length === 1 ? "it was" : "they were"}.`]
          : []),
        ...left,
      ].join(" ");
    }
  }
}

/** What a backup keeps of a key the change took away, which the copy leaves as it is: its own, or still what an earlier copy wrote. */
interface AfterGate {
  kept: StackReplacement[];
  stacks: CopyLeft["stacks"];
}

const nothingKept: AfterGate = { kept: [], stacks: [] };

/** A part of a merged file, an entry or a folder the copy left out (`MirrorResult.leftOut`), as the person reads it. */
function leftOutEntry(rel: string): Omit<StackReplacement, "harnessId" | "label"> {
  const colon = rel.indexOf(":");
  if (colon > 0) return describeKey(rel.slice(0, colon), rel.slice(colon + 1));
  if (rel.startsWith("skills/")) return { kind: "skill", text: rel.slice("skills/".length) };
  return { kind: "setting", text: rel.startsWith("plugins/") ? "the plugins’ files" : rel };
}

/* ── The account write ──────────────────────────────────────────────────── */

/** A stack as a gate's question is about it: a stack reordered, given a member or switched to safe mode since is another one. */
const stackKey = (stack: HarnessStack): string =>
  [stack.id, stack.mirrorMode, ...stack.members.map((m) => m.harnessId)].join("\0");

const labelIn = (stack: HarnessStack, harnessId: string): string => stack.members.find((m) => m.harnessId === harnessId)?.label ?? harnessId;

export function makeAccountWrite(overrides: Partial<AccountWriteDeps> = {}): AccountWrite {
  const deps: AccountWriteDeps = { ...realDeps, ...overrides };

  /** An account's name for a sentence, or its id when it cannot be read. */
  const nameOf = async (harnessId: string): Promise<string> => (await deps.getHarness(harnessId).catch(() => null))?.label ?? harnessId;

  /**
   * The copy to `writeAccount`'s stack, of `only` (everything when undefined). `counted`: what the copy may leave out that says
   * the change did not reach an account (a file the change wrote, a key of one it changed: `leftOutKey`); null counts everything.
   * A backup's own skill folder, or a key a backup edited that the first account dropped long ago, is left out at every copy and
   * says nothing about this change. A whole account left out always counts, and so does a plugin or marketplace switched on by
   * the copied settings that a backup could not be given. `after`: what the gate after the change found a backup keeps of a key
   * the change took away. `stacked`: the account was a stack's first when the change was made, for a stack that cannot be read
   * now. Never throws.
   */
  async function copyToStack(
    writeAccount: string, only: readonly string[] | undefined, counted: ReadonlySet<string> | null, after: AfterGate, stacked: boolean,
    giveBack: readonly ReplacedOriginal[] | undefined,
  ): Promise<CopyOutcome> {
    let stack: HarnessStack | null = null;
    const savedOn = (s: HarnessStack) => labelIn(s, writeAccount);
    const others = (s: HarnessStack) => s.members.filter((m) => m.harnessId !== writeAccount).map((m) => m.label);
    try {
      // Read again: the stack can have been edited or removed while the change ran, and its mode says what may be copied.
      stack = await deps.stackOf(writeAccount);
      if (!stack || stack.members.length < 2) return { copied: true, stacked: false, kept: [] };
      // The account is a backup now: the next copy replaces what was just changed on it.
      if (stack.members[0]?.harnessId !== writeAccount) {
        return { copied: false, stacked: true, kept: [], note: copyNote({ savedOn: savedOn(stack), notCopiedTo: [], why: "no-longer-first" }) };
      }
      const { warnings, leftOut, fates, replaced } = await deps.mirror(stack, {
        ...(only ? { only } : {}), ...(giveBack && giveBack.length > 0 ? { giveBack } : {}),
      });
      if (warnings.length > 0) console.warn(`[agetor:claude-ext] copying a change to the other accounts of a stack: ${warnings.join("; ")}`);
      const notCopied = (): CopyOutcome => ({ copied: false, stacked: true, kept: [], note: copyNote({ savedOn: savedOn(stack!), notCopiedTo: others(stack!) }) });
      // A mirror from before `leftOut` existed says nothing: its warnings then count.
      if (!leftOut && warnings.length > 0) return notCopied();
      const fateOf = new Map((fates ?? []).map((f) => [`${f.harnessId}\0${f.rel}`, f.fate]));
      const fate = (m: { harnessId: string; rel: string }): MirrorFate | undefined => fateOf.get(`${m.harnessId}\0${m.rel}`);
      const counts = (rel: string) => counted === null || counted.has(rel);
      const whole = new Set<string>();
      const kept = new Map<string, StackReplacement>();
      const left = emptyLeft();
      const add = (list: StackReplacement[], r: StackReplacement) => {
        if (!list.some((x) => rowOf(x) === rowOf(r))) list.push(r);
      };
      const entry = (m: { harnessId: string; rel: string }): StackReplacement => ({ harnessId: m.harnessId, label: labelIn(stack!, m.harnessId), ...leftOutEntry(m.rel) });
      for (const { harnessId, rel } of leftOut ?? []) {
        if (rel === null) {
          whole.add(labelIn(stack, harnessId));
          continue;
        }
        const became = fate({ harnessId, rel });
        // A key with a fate is a switch or a declaration the copied settings have and that account did not get.
        if (!counts(rel) && !(became !== undefined && rel.includes(":"))) continue;
        const r = entry({ harnessId, rel });
        if (became === "absent") add(left.absent, r);
        else kept.set(rowOf(r), r);
      }
      // What this copy gave back, or could not, is said whoever took the key away: it happens once.
      for (const f of fates ?? []) {
        if (f.fate === "given-back") add(left.givenBack, entry(f));
        else if (f.fate === "files-gone") add(left.filesGone, entry(f));
        else if (f.fate === "unreadable") add(left.unreadable, entry(f));
      }
      for (const r of after.kept) kept.set(rowOf(r), r);
      for (const r of after.stacks) add(left.stacks, r);
      const copied = whole.size === 0 && kept.size === 0 && left.absent.length === 0 && left.stacks.length === 0;
      const said = !copied || leftSentences(left).length > 0;
      return {
        copied, stacked: true, kept: [...kept.values()],
        ...(said ? { note: copyNote({ savedOn: savedOn(stack), notCopiedTo: [...whole], kept: [...kept.values()], left }) } : {}),
        ...(replaced && replaced.length > 0 ? { replaced } : {}),
      };
    } catch (e) {
      // The change is stored, so a copy that fails never turns into "your change failed". Nothing repeats it by itself: the next
      // copy of the same files makes it good (another change of them, the stack's Save, a swap), and the answer says who lacks it.
      console.warn(`[agetor:claude-ext] copying a change to the other accounts of a stack failed: ${e instanceof Error ? e.message : String(e)}`);
      if (stack && stack.members.length > 1) return { copied: false, stacked: true, kept: [], note: copyNote({ savedOn: savedOn(stack), notCopiedTo: others(stack) }) };
      // The stack could not be read: whether anything was copied is not known, and the answer says so.
      return stacked
        ? { copied: false, stacked: true, kept: [], note: copyNote({ savedOn: await nameOf(writeAccount), notCopiedTo: [], why: "unknown" }) }
        : { copied: false, stacked: false, kept: [] };
    }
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
      found = await deps.replacements(stack, { ...(edit ? { edit: notingKeys(edit, keys) } : {}), ...(only ? { only } : {}), seen });
    } catch (e) {
      // Unknown is never "nothing would be lost".
      console.warn(`[agetor:claude-ext] could not work out what copying a change would replace: ${e instanceof Error ? e.message : String(e)}`);
      throw new ExtError("ext-changed", "Agetor could not tell what copying this change to the other accounts of the stack would replace. Nothing was changed; try again.");
    }
    requireAccepted(describeReplacements(found));
    if (record) at?.checked.set(key, { seen, keys: [...keys] });
    return seen;
  }

  /**
   * The gate again, after the change, on the first account's files as they are now and under its lock: an entry the change
   * replaces that this request did not accept (a prediction that missed, or a key nobody predicted) holds the copy for the whole
   * stack, and is named. It asks nothing: the change is made. A gate that cannot tell holds the copy too. `held` null: copy.
   * Adds to `keys` the keys the change touched, as the two runs read them.
   */
  async function afterGate(writeAccount: string, before: MirrorGateDocs, only: readonly string[] | undefined, keys: Set<string>)
    : Promise<{ held: CopyOutcome | null } & AfterGate> {
    let stack: HarnessStack | null = null;
    try {
      stack = await deps.stackOf(writeAccount);
      // No copy follows, or it is refused for another reason (`copyToStack`).
      if (!stack || stack.members.length < 2 || stack.members[0]?.harnessId !== writeAccount) return { held: null, ...nothingKept };
      const now: MirrorGateDocs = new Map();
      const keptFound: MirrorReplacement[] = [];
      const found = await deps.replacements(stack, { ...(only ? { only } : {}), before, seen: now, kept: keptFound });
      for (const k of changedGateKeys(before, now)) keys.add(k);
      const at = request();
      const named = [...(at?.named.values() ?? [])];
      const left = describeReplacements(found).filter((r) => !coveredBy(r, named, at?.accepted ?? new Set()));
      if (left.length === 0) {
        const stacks = [true, false].flatMap((restorable) =>
          keptRows(keptFound.filter((k) => k.stacks?.restorable === restorable)).map((r) => ({ ...r, restorable })));
        return { held: null, kept: keptRows(keptFound.filter((k) => k.stacks === undefined)), stacks };
      }
      // Nothing is copied to any of the stack's other accounts.
      const notCopiedTo = stack.members.filter((m) => m.harnessId !== writeAccount).map((m) => m.label);
      const asked = left.filter((r) => coveredBy(r, named));
      const unasked = left.filter((r) => !coveredBy(r, named));
      return {
        held: { copied: false, stacked: true, kept: left, note: copyNote({ savedOn: labelIn(stack, writeAccount), notCopiedTo, why: "held", kept: asked, unasked }) },
        ...nothingKept,
      };
    } catch (e) {
      console.warn(`[agetor:claude-ext] could not work out what copying a change would replace: ${e instanceof Error ? e.message : String(e)}`);
      const notCopiedTo = stack ? stack.members.filter((m) => m.harnessId !== writeAccount).map((m) => m.label) : [];
      const savedOn = stack ? labelIn(stack, writeAccount) : await nameOf(writeAccount);
      return { held: { copied: false, stacked: true, kept: [], note: copyNote({ savedOn, notCopiedTo, why: "unknown" }) }, ...nothingKept };
    }
  }

  async function resolve(harnessId: string): Promise<Harness> {
    const harness = await deps.getHarness(harnessId);
    if (!harness) throw new ExtError("not-found", "That account no longer exists");
    return harness;
  }

  /** `fn` must not write to the account through this function again: the lock would wait for itself. */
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
    for (let here = await place(); ; ) {
      const { writeAccount } = here;
      const done = await deps.withLock(writeAccount, async () => {
        // A change or a mirror can have been in front of this one for minutes, and the stack edited meanwhile.
        here = await place();
        if (here.writeAccount !== writeAccount) return null;
        // Nothing of the account's changes: there is nothing to ask about, and nothing to copy.
        if (only?.length === 0) return { result: await fn(here), before: null, after: { held: null, ...nothingKept } };
        keys.clear();
        const before = await gate(writeAccount, edits, keys, only, identity, !edits);
        const result = await fn(here);
        if (opts.unchanged?.() === true) return { result, before: null, after: { held: null, ...nothingKept }, unchanged: true };
        return { result, before, after: before ? await afterGate(writeAccount, before, only, keys) : { held: null, ...nothingKept } };
      });
      if (!done) continue;
      if (only?.length === 0 || "unchanged" in done) return { result: done.result, copied: true, stacked: false, kept: [] };
      if (done.after.held) return { result: done.result, ...done.after.held };
      const counted = only ? new Set([...only, ...keys, ...(opts.touched ?? [])]) : null;
      return { result: done.result, ...(await copyToStack(writeAccount, only, counted, done.after, done.before !== null, opts.giveBack)) };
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
