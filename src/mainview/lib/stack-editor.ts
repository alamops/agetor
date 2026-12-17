/**
 * Pure harness-stack editor mechanics (Settings → Harnesses, stack cards and the editor subpage). Kept out of the
 * React component so add/remove/reorder, blocker/warning classification and
 * the >20-row virtual window can be unit-tested without a DOM.
 * Model and rules: docs/architecture/harness-stacks.md.
 */
import { modelDisplayName } from "../../shared/model-display.ts";
import type {
  Harness,
  HarnessLimitState,
  HarnessMirrorMode,
  HarnessStack,
  HarnessStackInput,
  HarnessStackKind,
  MirrorPlan,
  MirrorPreview,
  MirrorRestoreResult,
} from "../../shared/types.ts";
import { memberStateText } from "../../shared/harness-stack.ts";
import {
  joinRootPath,
  nonBlankRootValue,
  resolveClaudeRoot,
  resolveCodexRoot,
  type ProcessRootValues,
} from "../../shared/harness-config-root.ts";
import { ApiTransitError } from "./net-retry.ts";

/**
 * What each mirror mode copies, in the exact words the docs and CLI use
 * (review S6). Safe mode skips the executable/permission-bearing settings;
 * plugins and MCP servers are the tools the feature promises, so both modes
 * mirror them, along with the switches that say which skills and servers are on.
 */
export const MIRROR_MODE_COPY: Record<HarnessMirrorMode, string> = {
  full: "Full also mirrors settings hooks, permissions, status line and helper commands (Codex: notify), plus plugins, MCP servers and the on/off switches of skills and servers.",
  safe: "Safe skips settings hooks, permissions, status line and helper commands (Codex: notify); plugins, MCP servers and the on/off switches of skills and servers are still mirrored.",
};

export interface StackDraft {
  label: string;
  kind: HarnessStackKind;
  members: string[];
  mirrorMode: HarnessMirrorMode;
}

export interface DraftProblem {
  code: string;
  message: string;
  harnessId?: string;
}

export function emptyDraft(kind: HarnessStackKind = "claude-code"): StackDraft {
  return { label: "", kind, members: [], mirrorMode: "full" };
}

export function draftFromStack(stack: HarnessStack): StackDraft {
  return {
    label: stack.label,
    kind: stack.kind,
    members: stack.members.map((m) => m.harnessId),
    mirrorMode: stack.mirrorMode,
  };
}

export function addMember(draft: StackDraft, harnessId: string): StackDraft {
  if (draft.members.includes(harnessId)) return draft;
  return { ...draft, members: [...draft.members, harnessId] };
}

export function removeMember(draft: StackDraft, harnessId: string): StackDraft {
  return { ...draft, members: draft.members.filter((id) => id !== harnessId) };
}

/** Move a member to a new index (clamped). Position 0 is the primary. */
export function moveMember(draft: StackDraft, from: number, to: number): StackDraft {
  if (from < 0 || from >= draft.members.length) return draft;
  const target = Math.max(0, Math.min(draft.members.length - 1, to));
  if (target === from) return draft;
  const members = [...draft.members];
  const [item] = members.splice(from, 1);
  if (item === undefined) return draft;
  members.splice(target, 0, item);
  return { ...draft, members };
}

/** The PATCH body for an edit: only fields that actually changed. A rename
 *  must not resend `members` — the server treats a members field as
 *  mirror-relevant and re-copies the full config for nothing. */
export function draftPatch(
  original: HarnessStack,
  draft: StackDraft,
): Partial<Pick<StackDraft, "label" | "members" | "mirrorMode">> {
  const patch: Partial<Pick<StackDraft, "label" | "members" | "mirrorMode">> = {};
  if (draft.label !== original.label) patch.label = draft.label;
  const originalMembers = original.members.map((m) => m.harnessId);
  if (
    draft.members.length !== originalMembers.length
    || draft.members.some((id, i) => id !== originalMembers[i])
  ) {
    patch.members = draft.members;
  }
  if (draft.mirrorMode !== original.mirrorMode) patch.mirrorMode = draft.mirrorMode;
  return patch;
}

/** The PATCH body for a guarded edit: the changed fields plus
 *  `expectedUpdatedAt` (the `updatedAt` the draft was based on), so a stack
 *  edited elsewhere answers 409 instead of being overwritten. Empty when
 *  nothing changed — the caller shows "No changes to save" and sends nothing. */
export function guardedPatch(original: HarnessStack, draft: StackDraft): Partial<HarnessStackInput> {
  const patch = draftPatch(original, draft);
  if (Object.keys(patch).length === 0) return {};
  return { ...patch, expectedUpdatedAt: original.updatedAt };
}

/** True when saving this draft would re-run the mirror: a new stack with a
 *  backup, or an edit that changes members, their order, or the mirror mode
 *  (kind cannot change on an edit). A rename is not mirror-relevant. */
export function isMirrorRelevant(existing: HarnessStack | null | undefined, draft: StackDraft): boolean {
  if (!existing) return draft.members.length >= 2;
  if (draft.members.length < 2) return false;
  const patch = draftPatch(existing, draft);
  return patch.members !== undefined || patch.mirrorMode !== undefined;
}

/** The dry-run body for `POST /harness-stacks/mirror-preview`. */
export function previewBody(
  draft: StackDraft,
  stackId: string | null,
): { kind: HarnessStackKind; members: string[]; mirrorMode: HarnessMirrorMode; stackId?: string } {
  return {
    kind: draft.kind,
    members: draft.members,
    mirrorMode: draft.mirrorMode,
    ...(stackId ? { stackId } : {}),
  };
}

/** One backup account's slice of a preview, as the dialog lists it. Only the
 *  accounts with something to say are returned. Names only — values never
 *  reach the webview. */
export interface PreviewSection {
  harnessId: string;
  label: string;
  /** Files and keys the mirror will overwrite or remove. */
  overwrites: string[];
  /** Originals saved under the mirror backups first. */
  backedUp: string[];
  /** Items the account edited since the last mirror: left alone. */
  kept: string[];
  warnings: string[];
}

export function previewSections(preview: MirrorPreview): PreviewSection[] {
  return preview.plans
    .map((plan: MirrorPlan): PreviewSection => ({
      harnessId: plan.harnessId,
      label: plan.label,
      overwrites: [
        ...plan.files.update.map((f) => `${f} (overwritten)`),
        ...plan.files.remove.map((f) => `${f} (removed)`),
        ...plan.keys
          .filter((k) => k.action === "update" || k.action === "remove")
          .map((k) => `${k.file}: ${k.key} (${k.action === "update" ? "overwritten" : "removed"})`),
      ],
      backedUp: plan.backups,
      kept: plan.kept,
      warnings: plan.warnings,
    }))
    .filter((s) => s.overwrites.length + s.backedUp.length + s.kept.length + s.warnings.length > 0);
}

/** `HH:MM` for a cooldown's end; a different day adds the short date. */
export function formatUntil(ms: number, now: number = Date.now()): string {
  const d = new Date(ms);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const today = new Date(now);
  const sameDay = d.getFullYear() === today.getFullYear()
    && d.getMonth() === today.getMonth()
    && d.getDate() === today.getDate();
  return sameDay ? hhmm : `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${hhmm}`;
}

/** One cooldown chip on an account row. */
export interface CooldownChip {
  key: string;
  /** Visible text: `usage limit · until 14:30` (+ ` · for <model>`). */
  text: string;
  ariaLabel: string;
  model: string | null;
  /** Provider text, third-party data: render as plain text only. */
  message: string | null;
}

/** The active (not yet expired) cooldown rows of one account, soonest first.
 *  An account can carry several: one whole-account row and per-model rows. */
export function cooldownChips(
  limitStates: readonly HarnessLimitState[],
  harnessId: string,
  now: number = Date.now(),
): CooldownChip[] {
  return limitStates
    .filter((s) => s.harnessId === harnessId && s.exhaustedUntilMs > now)
    .sort((a, b) => a.exhaustedUntilMs - b.exhaustedUntilMs)
    .map((s) => {
      const t = memberStateText(s);
      const until = formatUntil(t.until, now);
      // Display only: the raw id stays on `model` (the clear-cooldown key).
      const shownModel = t.model ? modelDisplayName(null, t.model) : null;
      const forModel = shownModel ? ` for ${shownModel}` : "";
      return {
        key: `${s.harnessId}:${s.model ?? ""}`,
        text: `${t.reasonText} · until ${until}${shownModel ? ` · for ${shownModel}` : ""}`,
        ariaLabel: `Cooling: ${t.reasonText}${forModel}, until ${until}`,
        model: t.model,
        message: t.message,
      };
    });
}

/** The toast for a finished Restore: counts plus the first warnings. */
export function restoreSummary(result: MirrorRestoreResult): { empty: boolean; title: string; description: string } {
  const empty = result.restored.length + result.removed.length + result.kept.length === 0;
  if (empty && result.warnings.length === 0) {
    return { empty: true, title: "Nothing to restore", description: "" };
  }
  const parts = [
    `${result.restored.length} restored`,
    `${result.removed.length} removed`,
    `${result.kept.length} kept (edited on this account)`,
  ];
  const shown = result.warnings.slice(0, 3);
  const more = result.warnings.length - shown.length;
  const warnings = [...shown, ...(more > 0 ? [`…and ${more} more`] : [])];
  return {
    empty,
    title: empty ? "Nothing to restore" : "Pre-stack config restored",
    description: [parts.join(", "), ...warnings].join("; "),
  };
}

/** Split the account list into one group per stack (members in stack order)
 *  and the accounts that are in no stack. */
export function groupHarnesses(
  harnesses: readonly Harness[],
  stacks: readonly HarnessStack[],
): { stackGroups: Array<{ stack: HarnessStack; members: Harness[] }>; others: Harness[] } {
  const byId = new Map(harnesses.map((h) => [h.id, h] as const));
  const stacked = new Set<string>();
  const stackGroups = stacks.map((stack) => {
    const members: Harness[] = [];
    for (const m of stack.members) {
      const h = byId.get(m.harnessId);
      if (h) {
        members.push(h);
        stacked.add(h.id);
      }
    }
    return { stack, members };
  });
  return { stackGroups, others: harnesses.filter((h) => !stacked.has(h.id)) };
}

/** Blockers that prevent saving; mirrors the server's `validateInput`. */
export function draftBlockers(
  draft: StackDraft,
  ctx: {
    harnesses: readonly Harness[];
    stackId: string | null;
    /** account → the stack that already owns it (when not this one). */
    membership: ReadonlyMap<string, string>;
  },
): DraftProblem[] {
  const blockers: DraftProblem[] = [];
  if (draft.label.trim() === "") blockers.push({ code: "no-label", message: "Give the stack a name." });
  if (draft.members.length === 0) blockers.push({ code: "no-members", message: "Add at least one account." });
  if (new Set(draft.members).size !== draft.members.length) {
    blockers.push({ code: "duplicate-member", message: "An account can appear only once." });
  }
  // Mirror the server's same-home blocker (review nit): two members that read
  // and write one config root would share a login and a session store, so a
  // failover between them is meaningless and the mirror writes over itself.
  // The comparison is string-based here (the webview cannot realpath); the
  // server remains authoritative.
  const roots = new Map<string, string>();
  for (const id of draft.members) {
    const harness = ctx.harnesses.find((h) => h.id === id);
    if (!harness) {
      blockers.push({ code: "unknown-harness", harnessId: id, message: `Unknown account ${id}.` });
      continue;
    }
    if (harness.kind !== draft.kind) {
      blockers.push({ code: "mixed-kinds", harnessId: id, message: `${harness.label} is a ${harness.kind} account.` });
    }
    const root = configRootKey(harness);
    const clash = roots.get(root);
    if (clash) {
      blockers.push({
        code: "same-home",
        harnessId: id,
        message: `${harness.label} and ${clash} share the same config directory.`,
      });
    } else {
      roots.set(root, harness.label);
    }
    const owner = ctx.membership.get(id);
    if (owner && owner !== ctx.stackId) {
      blockers.push({ code: "already-in-stack", harnessId: id, message: `${harness.label} is already in another stack.` });
    }
  }
  return blockers;
}

/**
 * Stand-in for the core's process values, which the webview cannot see. The
 * real home becomes `~` — the server's comparison expands a leading `~` to
 * the real home, so `~/.claude` set explicitly still matches a home-less
 * account here exactly as it does there. Agetor's own `CLAUDE_CONFIG_DIR` /
 * `CODEX_HOME` are treated as unset; the server remains authoritative.
 */
const WEBVIEW_PROCESS_ROOTS: ProcessRootValues = { homeDir: "~", claudeConfigDir: null, codexHome: null };

/**
 * The config root a draft member would use, without touching the filesystem.
 * It runs the SAME precedence as the server's `effectiveHome` (the shared
 * `resolveClaudeRoot` / `resolveCodexRoot`, docs/architecture/harness-stacks.md):
 * env-map `CLAUDE_CONFIG_DIR` / `CODEX_HOME`, then the harness home
 * (`<home>/.codex` for codex), then the env-map `HOME` (`<HOME>/.claude`,
 * `<HOME>/.codex`), then the default. So two home-less accounts that differ
 * only by their env-map `HOME` are distinct roots (review N7), while every
 * account on the default root collapses to one key and still trips the
 * blocker. Lexical only: no realpath, no relative-path resolution.
 */
export function configRootKey(harness: Pick<Harness, "kind" | "home" | "env">): string {
  if (harness.kind === "claude-code") {
    return comparableRootKey(resolveClaudeRoot(harness, WEBVIEW_PROCESS_ROOTS).configDir);
  }
  if (harness.kind === "codex") {
    return comparableRootKey(resolveCodexRoot(harness, WEBVIEW_PROCESS_ROOTS).codexHome);
  }
  return nonBlankRootValue(harness.home) ? comparableRootKey(harness.home) : `__default-${harness.kind}__`;
}

/** The lexical half of the server's `comparableHome`: collapse `.`/`..`,
 *  repeated and trailing slashes, as `path.resolve` would. */
function comparableRootKey(p: string): string {
  const normalized = joinRootPath(p, "");
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

/** Non-blocking warnings shown next to a saveable draft. */
export function draftWarnings(draft: StackDraft, ctx: { harnesses: readonly Harness[] }): DraftProblem[] {
  const warnings: DraftProblem[] = [];
  if (draft.members.length < 2) {
    warnings.push({ code: "too-few-members", message: "A stack needs at least two accounts to fail over." });
  }
  if (draft.members.length > 10) {
    warnings.push({ code: "too-many-members", message: "More than 10 accounts makes the train hard to reason about." });
  }
  if (draft.mirrorMode === "full") {
    warnings.push({
      code: "full-mirror-hooks",
      message: "Full mirror copies settings hooks, permissions, status line and helper commands (Codex: notify) onto every backup.",
    });
  }
  for (const id of draft.members) {
    const harness = ctx.harnesses.find((h) => h.id === id);
    if (harness && !harness.enabled) {
      warnings.push({ code: "member-disabled", harnessId: id, message: `${harness.label} is disabled.` });
    }
  }
  return warnings;
}

export interface MemberPickerOption {
  harness: Harness;
  /** Shown after the label (`— disabled`, `— in stack "X"`), or null. */
  note: string | null;
  /** False only when the account cannot join this stack at all. */
  selectable: boolean;
}

/**
 * The "Add account" picker rows: every same-kind account not already in the
 * draft. An account in ANOTHER stack is listed but not selectable (the
 * server refuses it). A DISABLED account is selectable — the server and CLI
 * accept it with a `member-disabled` warning, which the editor shows too
 * (`draftWarnings`); the failover walk skips it until it is enabled (review
 * N5).
 */
export function memberPickerOptions(
  draft: StackDraft,
  ctx: {
    harnesses: readonly Harness[];
    stacks: readonly HarnessStack[];
    /** account → the stack that already owns it (when not this one). */
    membership: ReadonlyMap<string, string>;
  },
): MemberPickerOption[] {
  return ctx.harnesses
    .filter((h) => h.kind === draft.kind && !draft.members.includes(h.id))
    .map((harness) => {
      const otherStackId = ctx.membership.get(harness.id);
      if (otherStackId) {
        const otherLabel = ctx.stacks.find((s) => s.id === otherStackId)?.label ?? otherStackId;
        return { harness, note: `in stack "${otherLabel}"`, selectable: false };
      }
      return { harness, note: harness.enabled ? null : "disabled", selectable: true };
    });
}

/**
 * How a failed save reads. Stack create/edit mirrors the primary's config
 * inline, which can outlast the connection; the requests are sent with
 * `retry: false` (a replay would hit "already in another stack"), so a
 * transit failure means the save MAY have landed. The editor then says so
 * and reloads the stacks instead of claiming it failed (review S21).
 */
export function stackSaveFailure(error: unknown): { message: string; reload: boolean } {
  if (error instanceof ApiTransitError) {
    return {
      message: "The connection dropped before agetor answered — the stack may have been saved — reloading.",
      reload: true,
    };
  }
  return { message: error instanceof Error ? error.message : String(error), reload: false };
}

export interface VirtualWindow {
  start: number;
  end: number;
  /** Top padding in rows. */
  leading: number;
  /** Bottom padding in rows, so the scrollbar reflects the full list. */
  trailing: number;
  /** Rendered row count. */
  count: number;
}

/**
 * A small fixed-row window for a long member list. Above `threshold` rows the
 * list renders only the visible slice plus `overscan` rows on each side; the
 * leading spacer keeps the scrollbar honest. Below the threshold everything
 * renders (the common case).
 */
export function virtualWindow(args: {
  rowCount: number;
  scrollTop: number;
  rowHeight: number;
  viewportHeight: number;
  overscan?: number;
  threshold?: number;
}): VirtualWindow {
  const { rowCount, scrollTop, rowHeight, viewportHeight } = args;
  const overscan = args.overscan ?? 3;
  const threshold = args.threshold ?? 20;
  const safeRow = Math.max(1, rowHeight);
  const visible = Math.max(1, Math.ceil(viewportHeight / safeRow));
  if (rowCount <= threshold) return { start: 0, end: rowCount, leading: 0, trailing: 0, count: rowCount };
  const first = Math.max(0, Math.floor(scrollTop / safeRow) - overscan);
  const end = Math.min(rowCount, first + visible + overscan * 2);
  return { start: first, end, leading: first, trailing: rowCount - end, count: end - first };
}
