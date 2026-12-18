/**
 * A change to one account's Claude configuration (docs/plans/claude-mcp-plugins-parity.md §3.11, §7.2). In a stack it is made on
 * the first account, whichever one was asked, because the mirror copies that one over the others; the copy follows as soon as the
 * change is done. Sign-ins do not come here: they belong to one account and are never copied.
 *
 * The replace gate (docs/architecture/claude-extensions.md): before a change, the copy that would follow it is worked out dry
 * (`mirrorReplacements`, the mirror's own decisions). What it would take from another account of the stack that only that account
 * has is named, and the change is refused with `ext-stack-replaces` until the request accepts exactly that list
 * (`withAcceptedReplacements`). What the mirror wrote there itself is not the account's own, and the first account loses nothing:
 * it is the source.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { redactHookConfig, type ExtStackView, type StackReplacement } from "../../shared/claude-ext.ts";
import type { Harness, HarnessStack } from "../../shared/types.ts";
import { harnesses } from "../db-async.ts";
import {
  changedSettingsKeys,
  leftOutKey,
  mirrorReplacements,
  mirrorStack,
  withAccountConfigLock,
  type MirrorReplacement,
  type MirrorResult,
} from "../harness-mirror.ts";
import { harnessStacks } from "../harness-stacks.ts";
import { hookText } from "./hooks.ts";
import { ExtError, type AccountWrite } from "./types.ts";

type Json = Record<string, unknown>;
type Ctx = { writeAccount: string; members: string[]; mirrorsSettings: boolean };

export interface AccountWriteDeps {
  /** `harnesses.getByIdOrKind`. */
  getHarness(id: string): Promise<Harness | null | undefined>;
  /** `harnessStacks.getByMember`, by the account's own id. */
  stackOf(harnessId: string): Promise<HarnessStack | null>;
  /** The queue of one account that every mirror write and Restore of it also runs in. It cannot be re-entered. */
  withLock: typeof withAccountConfigLock;
  /** Copies the first account over every other one. Takes the lock of each account it writes. */
  mirror(stack: HarnessStack): Promise<MirrorResult>;
  /** What that copy would replace that the other accounts have of their own (`mirrorReplacements`). Reads only, takes no lock. */
  replacements(stack: HarnessStack, edit?: SettingsChange): Promise<MirrorReplacement[]>;
}

/** A change of the first account's `settings.json` about to be made, applied to a copy of the document; null for no change. */
export type SettingsChange = (doc: Json) => Json | null;

/**
 * `change`, adding to `keys` the keys of `settings.json` it changes each time it is applied. The gate applies it to what the first
 * account holds just before the change is made, so these are the keys the change touches.
 */
function notingKeys(change: SettingsChange, keys: Set<string>): SettingsChange {
  return (doc) => {
    const before = structuredClone(doc);
    const after = change(doc);
    for (const key of changedSettingsKeys(before, after ?? before)) keys.add(key);
    return after;
  };
}

const realDeps: AccountWriteDeps = {
  getHarness: (id) => harnesses.getByIdOrKind(id),
  stackOf: (harnessId) => harnessStacks.getByMember(harnessId),
  withLock: withAccountConfigLock,
  mirror: (stack) => mirrorStack(stack, {}),
  replacements: (stack, edit) => mirrorReplacements(stack, edit ? { edit: { "settings.json": edit } } : {}),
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
  /** Stacks whose plain gate passed in this request (`AccountWrite.check`): what that request itself changes next is not asked again. */
  checked: Set<string>;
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

/** Each entry of `accept` is the first characters of a hash of one replacement: the token lists exactly what was shown. */
const ID_CHARS = 10;

function idOf(r: StackReplacement): string {
  return createHash("sha256").update(`${r.harnessId}\0${r.kind}\0${r.text}`).digest("base64url").slice(0, ID_CHARS);
}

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
  const at: Asking = { open: true, accepted: acceptedIds(accept), named: new Map(), checked: new Set() };
  return asking.run(at, async () => {
    try {
      return await work();
    } catch (e) {
      if (!(e instanceof ExtError) || e.code !== "ext-stack-replaces" || !at.extraFirst) throw e;
      // The change asked about its own entries before its account write ran: what that write's copy replaces belongs in the
      // same question, or the person would be asked twice.
      for (const harnessId of new Set([...at.named.values()].map((r) => r.harnessId))) {
        const stack = await realDeps.stackOf(harnessId).catch(() => null);
        if (!stack) continue;
        const found = await realDeps.replacements(stack).catch(() => []);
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
 */
export function assertReplacements(extra: StackReplacement[]): void {
  const at = request();
  if (at && !at.gated && extra.some((r) => !at.accepted.has(idOf(r)))) at.extraFirst = true;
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

/**
 * The entries of one replaced value that only the account has: not in what the copy writes there, nor in what the first account
 * held before the change (that one the change itself takes away, for every account). A rule, folder or hook of a replaced
 * `permissions` or `hooks` is one entry each; anything else is one setting, named without its value, which may be a secret.
 */
function entriesOf(r: MirrorReplacement): Omit<StackReplacement, "harnessId" | "label">[] {
  const theirs = [r.next, r.before?.value];
  const setting = (text: string) => [{ kind: "setting" as const, text }];
  if (r.file === "settings.json" && r.key === "permissions" && isObj(r.own)) {
    const out: Omit<StackReplacement, "harnessId" | "label">[] = [];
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
      if (!theirs.some((t) => canonical(own(t, key)) === canonical(value))) out.push({ kind: "setting", text: `permissions.${key}` });
    }
    return out;
  }
  if (r.file === "settings.json" && r.key === "hooks" && isObj(r.own)) {
    const known = new Set(theirs.flatMap((t) => hooksIn(t).map((h) => h.key)));
    return hooksIn(r.own)
      .filter((h) => !known.has(h.key))
      .map((h) => ({ kind: "hook" as const, text: `${h.event}${h.matcher ? ` ${h.matcher}` : ""}: ${hookText(redactHookConfig(h.config))}` }));
  }
  if (r.before && canonical(r.own) === canonical(r.before.value)) return [];
  const [container, ...rest] = r.key.split(".");
  const name = rest.join(".");
  switch (r.file === ".claude.json" && container === "projects" ? "projects" : container) {
    case "env":
      return setting(`env ${name}`);
    case "mcpServers":
      return setting(`MCP server ${name}`);
    case "enabledPlugins":
      return setting(`plugin ${name}`);
    case "extraKnownMarketplaces":
      return setting(`marketplace ${name}`);
    case "skillOverrides":
      return [{ kind: "skill", text: name }];
    case "projects": {
      // `projects.<folder>.mcpServers.<name>`: the folder itself may hold dots.
      const at = r.key.lastIndexOf(".mcpServers.");
      return at < 0 ? [] : setting(`MCP server ${r.key.slice(at + ".mcpServers.".length)} of ${r.key.slice("projects.".length, at)}`);
    }
    default:
      return setting(r.key);
  }
}

/** The list the person is shown, one entry per row, in the stack's order. */
export function describeReplacements(found: readonly MirrorReplacement[]): StackReplacement[] {
  const out = new Map<string, StackReplacement>();
  for (const r of found) {
    for (const e of entriesOf(r)) {
      const item = { harnessId: r.harnessId, label: r.label, ...e };
      out.set(idOf(item), item);
    }
  }
  return [...out.values()];
}

/* ── The account write ──────────────────────────────────────────────────── */

export function makeAccountWrite(overrides: Partial<AccountWriteDeps> = {}): AccountWrite {
  const deps: AccountWriteDeps = { ...realDeps, ...overrides };

  /**
   * The copy to `writeAccount`'s stack; true when every other account has the change. `touched`: the files the change wrote and
   * the keys of them it changed (`leftOutKey`), of which only these count when the mirror leaves something out (a backup's own
   * skill folder, or a key a backup edited that the first account dropped long ago, is left out at every copy and says nothing
   * about this change); null counts everything. A whole account left out always counts. Never throws.
   */
  async function copyToStack(writeAccount: string, touched: readonly string[] | null): Promise<boolean> {
    try {
      // Read again: the stack can have been edited or removed while the change ran, and its mode says what may be copied.
      const stack = await deps.stackOf(writeAccount);
      if (!stack || stack.members.length < 2) return true;
      // The account is a backup now: the next copy replaces what was just changed on it.
      if (stack.members[0]?.harnessId !== writeAccount) return false;
      const { warnings, leftOut } = await deps.mirror(stack);
      if (warnings.length > 0) console.warn(`[agetor:claude-ext] copying a change to the other accounts of a stack: ${warnings.join("; ")}`);
      // A mirror from before `leftOut` existed says nothing: its warnings then count.
      if (!leftOut) return warnings.length === 0;
      return !leftOut.some((m) => m.rel === null || touched === null || touched.includes(m.rel));
    } catch (e) {
      // The change is stored. A copy that fails is repaired by the next one, so it never turns into "your change failed".
      console.warn(`[agetor:claude-ext] copying a change to the other accounts of a stack failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /** The gate: throws `ext-stack-replaces` unless the request accepted what the copy after a change would replace. */
  async function gate(harnessId: string, change?: SettingsChange, keys?: Set<string>): Promise<void> {
    const stack = await deps.stackOf(harnessId);
    if (!stack || stack.members.length < 2) return;
    const at = request();
    if (!change && at?.checked.has(stack.id)) return;
    if (at) at.gated = true;
    let found: MirrorReplacement[];
    try {
      found = await deps.replacements(stack, change && keys ? notingKeys(change, keys) : change);
    } catch (e) {
      // Unknown is never "nothing would be lost".
      console.warn(`[agetor:claude-ext] could not work out what copying a change would replace: ${e instanceof Error ? e.message : String(e)}`);
      throw new ExtError("ext-changed", "Agetor could not tell what copying this change to the other accounts of the stack would replace. Nothing was changed; try again.");
    }
    requireAccepted(describeReplacements(found));
    if (!change) at?.checked.add(stack.id);
  }

  async function resolve(harnessId: string): Promise<Harness> {
    const harness = await deps.getHarness(harnessId);
    if (!harness) throw new ExtError("not-found", "That account no longer exists");
    return harness;
  }

  /** `fn` must not write to the account through this function again: the lock would wait for itself. */
  async function withCopy<T>(harnessId: string, fn: (ctx: Ctx) => Promise<T>): Promise<{ result: T; copied: boolean }> {
    const harness = await resolve(harnessId);
    const change = settingsChange();
    const place = async (): Promise<ExtStackView> =>
      viewOf(await deps.stackOf(harness.id)) ?? { writeAccount: harness.id, members: [harness.id], mirrorsSettings: true };

    // The keys of `settings.json` the change touches, as the gate finds them. When it found none, no key left out counts.
    const keys = new Set<string>();
    for (let here = await place(); ; ) {
      const { writeAccount } = here;
      const done = await deps.withLock(writeAccount, async () => {
        // A change or a mirror can have been in front of this one for minutes, and the stack edited meanwhile.
        here = await place();
        if (here.writeAccount !== writeAccount) return null;
        keys.clear();
        await gate(writeAccount, change, keys);
        return { result: await fn(here) };
      });
      if (!done) continue;
      // A settings change writes the first account's `settings.json` and nothing else.
      const touched = change ? ["settings.json", ...[...keys].map((key) => leftOutKey("settings.json", key))] : null;
      return { result: done.result, copied: await copyToStack(writeAccount, touched) };
    }
  }

  const write = async <T>(harnessId: string, fn: (ctx: Ctx) => Promise<T>): Promise<T> => (await withCopy(harnessId, fn)).result;
  return Object.assign(write, {
    withCopy,
    async check(harnessId: string): Promise<void> {
      await gate((await resolve(harnessId)).id);
    },
  });
}
