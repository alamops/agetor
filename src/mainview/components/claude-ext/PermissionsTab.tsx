/**
 * The Permissions tab of the extensions manager: allow, ask and deny rules and extra folders, each with the file it is in
 * (docs/plans/claude-mcp-plugins-parity.md §3.10). What may be removed is decided by the core (`actions`).
 *
 * Also what the Hooks tab shares with it, as both edit Claude's settings files: making a change and offering its undo, saying why
 * one failed, and the messages above a list.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import type {
  ExtChangeResult,
  ExtContext,
  ExtFileProblem,
  ExtOk,
  ExtReply,
  ExtScope,
  ExtSettingsResult,
  ExtStackView,
  FolderRow,
  RuleRow,
  RulesResponse,
  SettingsSource,
  SettingsTargetKind,
} from "../../../shared/claude-ext.ts";
import { escapeControlChars } from "../../../shared/terminal-text.ts";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { api } from "@/lib/api";
import {
  getClaudeExtState,
  isClaudeExtBusy,
  isClaudeExtDeclined,
  runClaudeExtAction,
  useClaudeExt,
  useClaudeExtRead,
  type ClaudeExtReadState,
  type ClaudeExtTabProps,
} from "@/lib/claude-ext-store";
import { allowedScopes, PROJECT_ACCESS_NOTE } from "@/lib/claude-ext-view";
import { cn } from "@/lib/utils";
import {
  BUSY_BUTTON_CLASS,
  changeToast,
  errorText,
  failureTitle,
  freeText,
  keptText,
  readErrorText,
  revealPath,
  settingsFileOf,
  subjectText,
  toastFailure,
  toastText,
  useMountedRef,
  type ChangeSubject,
} from "./common.tsx";
import { FOCUS_HOME } from "./focus-home.ts";
import { FolderForm, RULE_BEHAVIORS, RuleForm } from "./RuleForm.tsx";
import { settingsScopeNotes, type ScopeNotes } from "./ScopePicker.tsx";

/* ── Changing a settings file ───────────────────────────────────────────── */

/** Why a change did not work: what the request failed with, which `common.tsx` words, and what it was about. */
export interface SettingsFailure {
  error: unknown;
  /** Named when nobody knows whether the change was made. */
  subject?: ChangeSubject;
}

/** Over a refused change, in a toast and above a list or form. `failureTitle` replaces it where nobody knows. */
const NOT_CHANGED = "Claude’s settings were not changed";

/**
 * Where a change that the stack's other accounts did not get is: only on a backup account (its own entry), or on the first one,
 * not copied (a stack in safe mode, or a copy that failed). Null when every account has it. `stack` is the list's, null when not
 * known.
 */
function notCopiedNote(result: ExtSettingsResult, stack: ExtStackView | null, accountLabel: (harnessId: string) => string): string | null {
  const at = result.writeAccount;
  if (result.mirrored || at === null) return null;
  const name = (id: string) => escapeControlChars(accountLabel(id));
  if (stack && stack.writeAccount !== at) return `Changed on ${name(at)} only.`;
  const others = (stack?.members ?? []).filter((m) => m !== at).map(name);
  return `Saved on ${name(at)}. It was not copied to ${others.length > 0 ? others.join(", ") : "the stack’s other accounts"}.`;
}

/**
 * The message of a stored change. `accountLabel` names the accounts of `stack`, the list's stack (null when there is none or it is
 * not known). The core's note, when it gave one, says what the copy left out in its own words; this tab's words stand in for one it
 * did not give.
 */
export function changeNotice(
  result: ExtSettingsResult,
  done: string,
  accountLabel: (harnessId: string) => string,
  stack: ExtStackView | null = null,
): { title: string; description?: string; backupId: string | null } {
  const parts = result.note
    ? [freeText(result.note)]
    : [notCopiedNote(result, stack, accountLabel), result.mirrored ? null : keptText(result.kept)].filter((p): p is string => p !== null);
  return {
    title: result.changed ? done : "The file already says so. Nothing was changed.",
    ...(parts.length > 0 ? { description: parts.join(" ") } : {}),
    backupId: result.backupId,
  };
}

/** What a change reaches outside the store. */
export interface SettingsPorts {
  toast: Pick<typeof toast, "success" | "warning" | "error">;
  /** An undo is copied to the stack like the change was, so its answer can say what the copy left out. */
  undo(scope: ExtScope, backupId: string): Promise<ExtReply<ExtOk & Partial<Pick<ExtChangeResult, "waiting" | "held" | "note" | "mirrored" | "kept">>>>;
  reveal(path: string): Promise<{ revealed: boolean }>;
}
const appPorts: SettingsPorts = {
  toast,
  undo: (scope, backupId) => api.undoClaudeExtSettings(scope, backupId),
  reveal: (path) => api.revealPath({ path }),
};

/** Long enough to read what was done and decide against it. */
const UNDO_TOAST_MS = 10_000;

/** "The change to the allow rule Bash(git *)": what an Undo is about. */
const undoSubject = ({ what }: ChangeSubject): ChangeSubject => ({ what: `The change to ${what.charAt(0).toLowerCase()}${what.slice(1)}`, done: "undone" });

async function undoSettingsChange(scope: ExtScope, backupId: string, subject: ChangeSubject, ports: SettingsPorts): Promise<void> {
  try {
    const undone = await runClaudeExtAction({ scope, key: `settings-undo:${backupId}`, run: () => ports.undo(scope, backupId) });
    const { kind, description, ...rest } = changeToast({ waiting: 0, held: false, ...undone });
    ports.toast[kind]("Undone", { ...rest, ...(description === undefined ? {} : { description: toastText(description) }) });
  } catch (e) {
    // "Cancel" to what putting it back would replace on the stack's other accounts: nothing changed, as they chose.
    if (isClaudeExtDeclined(e)) return;
    toastFailure("Could not undo", e, ports, undoSubject(subject));
  }
}

export interface SettingsChange {
  scope: ExtScope;
  /** `runClaudeExtAction`'s key. */
  key: string;
  run: () => Promise<ExtReply<ExtSettingsResult>>;
  /** "Rule added". */
  done: string;
  /** What is changed, for when nobody knows whether it was. */
  subject: ChangeSubject;
  accountLabel: (harnessId: string) => string;
  /** The list's stack: says which accounts did not get the change. */
  stack?: ExtStackView | null;
}

/**
 * Makes one change and says so, with an Undo. Null when it is stored; `"declined"` when the user said no to what it would replace
 * on the stack's other accounts, so nothing was changed and nothing failed; a failure is the caller's to show.
 */
export async function makeSettingsChange(change: SettingsChange, ports: SettingsPorts = appPorts): Promise<SettingsFailure | "declined" | null> {
  let result: ExtSettingsResult;
  try {
    result = await runClaudeExtAction({ scope: change.scope, key: change.key, run: change.run });
  } catch (error) {
    return isClaudeExtDeclined(error) ? "declined" : { error, subject: change.subject };
  }
  const { title, description, backupId } = changeNotice(result, change.done, change.accountLabel, change.stack ?? null);
  // The same rule as every other change of the manager: one that not every account has, or that comes with a note, stays.
  const { kind, duration = UNDO_TOAST_MS } = changeToast(result);
  ports.toast[kind](title, {
    ...(description === undefined ? {} : { description: toastText(description) }),
    ...(kind === "success" && backupId === null ? {} : { duration }),
    // A sonner action: the window's Tab ring reaches it, so nobody moves the focus to it.
    ...(backupId === null
      ? {}
      : { action: { label: "Undo", onClick: () => void undoSettingsChange(change.scope, backupId, change.subject, ports) } }),
  });
  return null;
}

/**
 * The accounts' names, where a stack makes the list or a change about another account than the asked one. Read once per stack;
 * until then, or when it cannot be read, an account is named by its id.
 */
function useAccountLabels(context: ExtContext | null): (harnessId: string) => string {
  const members = context?.stack?.members ?? [];
  const [labels, setLabels] = useState<ReadonlyMap<string, string>>(new Map());
  const wanted = members.filter((m) => m !== context?.harnessId && !labels.has(m)).join(" ");
  useEffect(() => {
    if (wanted === "") return;
    let live = true;
    api.listHarnesses().then(
      ({ harnesses }) => {
        if (live) setLabels(new Map(harnesses.map((h) => [h.id, h.label])));
      },
      () => {
        // The account's id is shown instead.
      },
    );
    return () => {
      live = false;
    };
  }, [wanted]);
  // A change that ends later names the accounts as they are known by then.
  const latest = useRef({ context, labels });
  latest.current = { context, labels };
  return useCallback((id: string) => {
    const { context: at, labels: known } = latest.current;
    return at && id === at.harnessId ? at.harnessLabel : known.get(id) ?? id;
  }, []);
}

/**
 * A change's failure, where it came from: the open form (`from`), a row's button (`row`, its remove key), or neither. `key` is the
 * change's: trying it again takes its failure away.
 */
export type PlacedFailure = SettingsFailure & { from: object | null; row?: string; key: string; /** Its React key. */ id: number };
let failureSeq = 0;

export interface SettingsChanges {
  /** Why changes failed, oldest first, each with the form or row it came from. One does not take another's place. */
  failures: readonly PlacedFailure[];
  /** Takes one away: it was read, or its form was closed. */
  dismiss(failure: PlacedFailure): void;
  busy(key: string): boolean;
  /** What each scope means here, for the forms (`settingsScopeNotes`). */
  scopeNotes: ScopeNotes;
  /** True when it was stored. A second call for a key that is still under way does nothing. */
  change(a: Pick<SettingsChange, "key" | "run" | "done" | "subject"> & { from: object | null; row?: string }): Promise<boolean>;
}

export function useSettingsChanges(scope: ExtScope, context: ExtContext | null): SettingsChanges {
  const store = useClaudeExt();
  const labelOf = useAccountLabels(context);
  const [failures, setFailures] = useState<readonly PlacedFailure[]>([]);
  const mounted = useMountedRef();
  return {
    failures,
    dismiss: (failure) => setFailures((all) => all.filter((f) => f !== failure)),
    busy: (key) => isClaudeExtBusy(store, scope, key),
    scopeNotes: settingsScopeNotes(context, labelOf),
    async change({ from, row, ...change }) {
      // Not from `store`: two clicks can come before it is drawn again.
      if (isClaudeExtBusy(getClaudeExtState(), scope, change.key)) return false;
      // The same change tried again: its last failure is no longer what happened. Another's stays.
      setFailures((all) => all.filter((f) => f.key !== change.key));
      const failed = await makeSettingsChange({ scope, accountLabel: labelOf, stack: context?.stack ?? null, ...change });
      if (failed === "declined") return false;
      if (failed && mounted.current) setFailures((all) => [...all, { ...failed, from, key: change.key, id: ++failureSeq, ...(row === undefined ? {} : { row }) }]);
      else if (failed) toastFailure(NOT_CHANGED, failed.error, undefined, failed.subject);
      return failed === null;
    },
  };
}

export interface FormSlot<F extends object> {
  form: F | null;
  /** `form` is a new object each time: a change that ends later is told by it from the form that is open by then. */
  open(form: F, opener: HTMLElement): void;
  /** With `only`, nothing happens when another form is open by now. */
  close(only?: F): void;
}

/** Which form is open. The control that opened it gets the focus back, unless the user has moved on to something else. */
export function useFormSlot<F extends object>(): FormSlot<F> {
  const [form, setForm] = useState<F | null>(null);
  const current = useRef<F | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  // The button is handed over: in the app's WebKit view a click does not focus one, so `activeElement` does not tell it.
  const open = useCallback((next: F, from: HTMLElement) => {
    opener.current = from;
    current.current = next;
    setForm(next);
  }, []);
  const close = useCallback((only?: F) => {
    if (only !== undefined && current.current !== only) return;
    const at = document.activeElement;
    if (!at || at === document.body || at.closest("[data-ext-form]")) opener.current?.focus();
    current.current = null;
    setForm(null);
  }, []);
  return { form, open, close };
}

/**
 * A failure belongs in the form it came from while that is open, at the row whose button it came from while that row is listed
 * (`rows`, by remove key), and above the list otherwise: it is never dropped.
 */
export function placeFailure<T extends { from: object | null; row?: string }>(
  failure: T | null,
  form: object | null,
  rows: ReadonlySet<string> = new Set(),
): { inForm: T | null; atRow: T | null; aboveList: T | null } {
  if (failure === null) return { inForm: null, atRow: null, aboveList: null };
  if (failure.from !== null && failure.from === form) return { inForm: failure, atRow: null, aboveList: null };
  if (failure.row !== undefined && rows.has(failure.row)) return { inForm: null, atRow: failure, aboveList: null };
  return { inForm: null, atRow: null, aboveList: failure };
}

/**
 * Every failure placed as `placeFailure` says. The form shows its newest; a row shows its own; the list has the rest, oldest
 * first.
 */
export function placeFailures<T extends { from: object | null; row?: string }>(
  failures: readonly T[],
  form: object | null,
  rows: ReadonlySet<string> = new Set(),
): { inForm: T | null; atRow: ReadonlyMap<string, T>; aboveList: T[] } {
  let inForm: T | null = null;
  const atRow = new Map<string, T>();
  const aboveList: T[] = [];
  for (const f of failures) {
    const at = placeFailure(f, form, rows);
    if (at.inForm) inForm = at.inForm;
    else if (at.atRow) atRow.set(at.atRow.row!, at.atRow);
    else aboveList.push(f);
  }
  return { inForm, atRow, aboveList };
}

/**
 * React keys for the rows of a list, from what each row is (`id`), never from its place: a row keeps its element, and the focus
 * in it, when one above it goes. Two rows that are the same are told apart by how many came before.
 */
export function stableKeys<T>(rows: readonly T[], id: (row: T) => string): string[] {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const key = id(row);
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return n === 0 ? key : `${key} #${n + 1}`;
  });
}

/* ── Above a list ───────────────────────────────────────────────────────── */

export function SettingsFailureNotice({ failure, onReveal, onDismiss, testId }: {
  failure: SettingsFailure;
  onReveal(path: string): void;
  onDismiss?: () => void;
  testId: string;
}) {
  const message = errorText(failure.error);
  const path = settingsFileOf(failure.error);
  /** As it is shown; `errorText` writes the message's own characters out the same way. */
  const shownPath = path === null ? null : escapeControlChars(path);
  return (
    <Notice tone="danger" data-testid={testId}>
      <p className="break-words font-medium">{failureTitle(NOT_CHANGED, failure.error, failure.subject)}</p>
      <p className="whitespace-pre-line break-words">{message}</p>
      {/* The message comes from the core and names the file; a path it left out is not kept from the user. */}
      {shownPath !== null && !message.includes(shownPath) && <p className="break-all font-mono text-2xs">{shownPath}</p>}
      {(path !== null || onDismiss) && (
        <div className="flex flex-wrap gap-2">
          {path !== null && (
            <Button type="button" size="sm" variant="outline" data-testid={`${testId}-reveal`} title={shownPath ?? undefined} onClick={() => onReveal(path)}>
              Show file
            </Button>
          )}
          {onDismiss && (
            <Button type="button" size="sm" variant="ghost" data-testid={`${testId}-dismiss`} onClick={onDismiss}>
              Dismiss
            </Button>
          )}
        </div>
      )}
    </Notice>
  );
}

const PROBLEM_TEXT: Record<ExtFileProblem["code"], (path: string) => string> = {
  "ext-settings-unparsable": (path) => `${path} could not be read as settings, so what it holds may be missing here. Fix it by hand.`,
  "ext-settings-unknown-location": () =>
    "Agetor could not tell where Claude keeps “Only me, this repository” for this task, so what it holds may be missing here.",
  "ext-settings-symlink": (path) =>
    `${path} is reached through a link to another place, so a change made here could land in another file, such as your settings for every project. Agetor lists what it holds and does not change it. To change it, edit the file the link leads to.`,
};

export interface SettingsTabFrameProps {
  /** Starts every test id of the tab. */
  testId: string;
  /** What the list holds, in a sentence: "rules and folders". */
  what: string;
  read: ClaudeExtReadState<{ context: ExtContext; problems: ExtFileProblem[] }>;
  /** False: the task's session was started by an older build, and nothing is changed from here. */
  supported: boolean;
  /** Of changes made in the list, not in a form, oldest first. */
  failures: readonly PlacedFailure[];
  onReveal(path: string): void;
  onDismiss(failure: PlacedFailure): void;
  onRetry(): void;
  /** Drawn once there is a list. */
  children: ReactNode;
}

export function SettingsTabFrame({ testId, what, read, supported, failures, onReveal, onDismiss, onRetry, children }: SettingsTabFrameProps) {
  const { data, error, loading } = read;
  const accessNote = data ? PROJECT_ACCESS_NOTE[data.context.project] : null;
  return (
    <div className="min-w-0 space-y-4" data-testid={testId} aria-busy={loading || undefined}>
      {!supported && (
        <Notice tone="warning" data-testid={`${testId}-unsupported`}>
          Restart session to manage {what}. This one was started by an older version of Agetor, so they can only be looked at here.
        </Notice>
      )}
      {error !== null && error !== undefined && (
        <Notice
          tone="danger"
          data-testid={`${testId}-error`}
          action={
            <Button type="button" size="sm" variant="outline" data-testid={`${testId}-retry`} onClick={onRetry}>
              Try again
            </Button>
          }
        >
          <p className="break-words">
            {data ? "This list may be old: " : ""}
            {readErrorText(error)}
          </p>
        </Notice>
      )}
      {failures.map((failure) => (
        <SettingsFailureNotice key={failure.id} failure={failure} onReveal={onReveal} onDismiss={() => onDismiss(failure)} testId={`${testId}-failure`} />
      ))}
      {data?.problems.map((p) => (
        <Notice
          key={`${p.code} ${p.path}`}
          tone="warning"
          data-testid={`${testId}-problem`}
          data-path={p.path}
          action={
            <Button type="button" size="sm" variant="outline" data-testid={`${testId}-problem-reveal`} title={escapeControlChars(p.path)} onClick={() => onReveal(p.path)}>
              Show file
            </Button>
          }
        >
          <p className="break-words">{PROBLEM_TEXT[p.code](escapeControlChars(p.path))}</p>
        </Notice>
      ))}
      {accessNote && (
        <p className="text-2xs text-muted-foreground" data-testid={`${testId}-access`}>
          {accessNote}
        </p>
      )}
      {data?.context.answeredBy === "files" && (
        <p className="text-2xs text-muted-foreground" data-testid={`${testId}-files-only`}>
          Claude did not answer, so this is what its settings files hold. What an organization or a plugin adds is not listed.
        </p>
      )}
      {loading && !data && (
        <p role="status" className="text-xs text-muted-foreground" data-testid={`${testId}-loading`}>
          Loading…
        </p>
      )}
      {data && children}
    </div>
  );
}

/* ── A row ──────────────────────────────────────────────────────────────── */

/** Only a row with an action is in one of these. */
export const isSettingsTarget = (source: SettingsSource): source is SettingsTargetKind =>
  source === "user" || source === "local" || source === "local-worktree" || source === "project" || source === "own";

/** On a row read through a link, which nothing here changes. */
export const LINKED_REASON = "Reached through a link: Agetor does not change this file.";

/** The files read through a link (`ext-settings-symlink`): their rows are read-only, and say why. */
export const linkedPaths = (problems: readonly ExtFileProblem[]): ReadonlySet<string> =>
  new Set(problems.filter((p) => p.code === "ext-settings-symlink").map((p) => p.path));

/**
 * Above a list that has entries a backup account of a stack has of its own (source `own`). `can`: what its rows offer. In safe
 * mode the whole file is listed, so nothing here says the first account lacks an entry.
 */
export function OwnEntriesNote({ rows, can, testId }: {
  rows: readonly { source: SettingsSource; sourceLabel: string }[];
  can: "removed" | "changed or removed";
  testId: string;
}) {
  const own = rows.find((r) => r.source === "own");
  if (!own) return null;
  return (
    <Notice tone="info" data-testid={testId}>
      What is marked “{escapeControlChars(own.sourceLabel)}” is in this account’s own settings file. It can be {can} here, and that changes
      this account only. Something new is added on the stack’s first account.
    </Notice>
  );
}

/** Whose settings it is in and the file, on one line. */
export function EntrySource({ row, testId }: { row: { sourceLabel: string; path: string | null }; testId: string }) {
  const text = [row.sourceLabel, row.path].filter(Boolean).map((t) => escapeControlChars(t!)).join(" · ");
  return (
    <p className="truncate text-2xs text-muted-foreground" title={text} data-testid={testId}>
      {text}
    </p>
  );
}

/** Where a row's buttons would be, for one that nobody can change here. `reason` says why, where the row does not. */
export function ReadOnlyMark({ testId, reason }: { testId: string; reason?: string }) {
  return (
    <span className="shrink-0 rounded-full border border-border px-2 py-0.5 text-2xs text-muted-foreground" data-testid={testId} title={reason}>
      Read-only
      {reason && <span className="sr-only">. {reason}</span>}
    </span>
  );
}

/* ── The tab ────────────────────────────────────────────────────────────── */

const TEST_ID = "claude-ext-permissions";

export type PermissionsTabProps = ClaudeExtTabProps;

export const ruleRemoveKey = (r: RuleRow): string => `rule-remove:${r.source}:${r.behavior}:${r.rule}`;
/** "The allow rule Bash(git *)", for a change whose outcome nobody knows. */
const ruleSubject = (behavior: RuleRow["behavior"], rule: string): string => `The ${behavior} rule ${subjectText(rule)}`;
export const folderRemoveKey = (f: FolderRow): string => `folder-remove:${f.source}:${f.folder}`;

export interface PermissionsViewProps {
  data: RulesResponse;
  /** False: nothing can be added or removed. */
  editable: boolean;
  /** Removes that failed, each drawn under its row, by the row's remove key. */
  rowFailures?: ReadonlyMap<string, ReactNode>;
  /** The open form, drawn under its own button. */
  form: "rule" | "folder" | null;
  ruleForm: ReactNode;
  folderForm: ReactNode;
  busy(key: string): boolean;
  onToggleForm(form: "rule" | "folder", opener: HTMLElement): void;
  onRemoveRule(row: RuleRow): void;
  onRemoveFolder(row: FolderRow): void;
}

const ruleIdentity = (r: RuleRow): string => JSON.stringify([r.source, r.path, r.sourceLabel, r.behavior, r.rule]);
const folderIdentity = (f: FolderRow): string => JSON.stringify([f.source, f.path, f.sourceLabel, f.folder]);

export function PermissionsView(p: PermissionsViewProps) {
  const { rules, folders, managedOnly, problems } = p.data;
  const linked = linkedPaths(problems);
  const failureAt = (key: string) => p.rowFailures?.get(key) ?? null;
  const folderKeys = stableKeys(folders, folderIdentity);
  return (
    <>
      <section className="min-w-0 space-y-3" aria-labelledby={`${TEST_ID}-rules-title`}>
        <SectionHead
          titleId={`${TEST_ID}-rules-title`}
          title="Rules"
          note="What Claude may do without asking, must ask about, or must never do. A change reaches running sessions within seconds."
          addLabel="Add rule"
          addTestId={`${TEST_ID}-add-rule`}
          open={p.form === "rule"}
          blocked={p.form === "folder"}
          editable={p.editable}
          onToggle={(opener) => p.onToggleForm("rule", opener)}
        />
        {p.form === "rule" && p.ruleForm}
        <OwnEntriesNote rows={[...rules, ...folders]} can="removed" testId={`${TEST_ID}-own`} />
        {managedOnly && (
          <Notice tone="warning" data-testid={`${TEST_ID}-managed-only`}>
            Your organization allows only its own rules. The others are listed and have no effect.
          </Notice>
        )}
        {rules.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid={`${TEST_ID}-rules-empty`}>
            No rules yet.
          </p>
        ) : (
          RULE_BEHAVIORS.map((b) => {
            const rows = rules.filter((r) => r.behavior === b.value);
            const keys = stableKeys(rows, ruleIdentity);
            return (
              <div key={b.value} role="group" aria-labelledby={`${TEST_ID}-${b.value}-title`} className="min-w-0 space-y-1" data-testid={`${TEST_ID}-group-${b.value}`}>
                <h4 id={`${TEST_ID}-${b.value}-title`} className="text-xs font-medium text-foreground">
                  {b.label} <span className="font-normal text-muted-foreground">({rows.length})</span>
                </h4>
                {rows.length === 0 ? (
                  <p className="text-2xs text-muted-foreground">None.</p>
                ) : (
                  <ul className="space-y-1">
                    {rows.map((r, i) => (
                      <EntryRow
                        key={keys[i]}
                        kind="rule"
                        text={r.rule}
                        name={`the ${b.label.toLowerCase()} rule ${r.rule}`}
                        description={r.description}
                        row={r}
                        data={{ "data-rule": r.rule, "data-behavior": r.behavior }}
                        removable={p.editable && r.actions.includes("remove")}
                        linked={r.path !== null && linked.has(r.path)}
                        busy={p.busy(ruleRemoveKey(r))}
                        failure={failureAt(ruleRemoveKey(r))}
                        onRemove={() => p.onRemoveRule(r)}
                      />
                    ))}
                  </ul>
                )}
              </div>
            );
          })
        )}
      </section>

      <section className="min-w-0 space-y-3" aria-labelledby={`${TEST_ID}-folders-title`}>
        <SectionHead
          titleId={`${TEST_ID}-folders-title`}
          title="Extra folders"
          note="Folders Claude may work in beside the one it was started in."
          addLabel="Add folder"
          addTestId={`${TEST_ID}-add-folder`}
          open={p.form === "folder"}
          blocked={p.form === "rule"}
          editable={p.editable}
          onToggle={(opener) => p.onToggleForm("folder", opener)}
        />
        {p.form === "folder" && p.folderForm}
        {folders.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid={`${TEST_ID}-folders-empty`}>
            No extra folders.
          </p>
        ) : (
          <ul className="space-y-1">
            {folders.map((f, i) => (
              <EntryRow
                key={folderKeys[i]}
                kind="folder"
                text={f.folder}
                name={`the folder ${f.folder}`}
                row={f}
                data={{ "data-folder": f.folder }}
                removable={p.editable && f.actions.includes("remove")}
                linked={f.path !== null && linked.has(f.path)}
                busy={p.busy(folderRemoveKey(f))}
                failure={failureAt(folderRemoveKey(f))}
                onRemove={() => p.onRemoveFolder(f)}
              />
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

/** On a button that would replace an open form, and what was typed in it. */
export const FORM_OPEN_REASON = "Save or cancel the open form first";

/** A section's title, what it is about, and the button that opens its form. */
export function SectionHead({ titleId, title, note, addLabel, addTestId, open, blocked, editable, onToggle }: {
  titleId: string;
  title: string;
  note: string;
  addLabel: string;
  addTestId: string;
  open: boolean;
  /** Another form is open. */
  blocked: boolean;
  editable: boolean;
  onToggle(opener: HTMLElement): void;
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0 space-y-0.5">
        <h3 id={titleId} className="text-sm font-medium">{title}</h3>
        <p className="text-2xs text-muted-foreground">{note}</p>
      </div>
      {editable && (
        // Not `disabled`: it keeps the focus and can say why it does nothing.
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={cn("shrink-0", BUSY_BUTTON_CLASS)}
          aria-expanded={open}
          aria-disabled={blocked || undefined}
          title={blocked ? FORM_OPEN_REASON : undefined}
          data-testid={addTestId}
          onClick={(e) => {
            if (!blocked) onToggle(e.currentTarget);
          }}
        >
          {addLabel}
        </Button>
      )}
    </div>
  );
}

/** A row's frame: an entry of a backup account's own is set apart, and a failure of its button is drawn under it. */
export function settingsRowClass(source: SettingsSource): string {
  return cn(
    "min-w-0 space-y-2 rounded-md border px-3 py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
    source === "own" ? "border-dashed border-info/60 bg-info/5" : "border-border",
  );
}

function EntryRow({ kind, text, name, description, row, data, removable, linked, busy, failure, onRemove }: {
  kind: "rule" | "folder";
  text: string;
  /** What the row is, for its button's name: "the allow rule Edit". Its file's label is added, as the same entry can be in two. */
  name: string;
  description?: string;
  row: RuleRow | FolderRow;
  data: Record<`data-${string}`, string>;
  removable: boolean;
  /** Its file is read through a link. */
  linked: boolean;
  busy: boolean;
  failure: ReactNode;
  onRemove(): void;
}) {
  const id = `${TEST_ID}-${kind}`;
  // From a file anybody may have written: a character that hides or reorders text is written out.
  const shown = escapeControlChars(text);
  return (
    <li {...FOCUS_HOME} data-testid={id} data-source={row.source} {...data} className={settingsRowClass(row.source)}>
      <div className="flex min-w-0 items-center justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="truncate font-mono text-xs text-foreground" title={shown}>{shown}</p>
          {description && (
            <p className="truncate text-2xs text-muted-foreground" title={escapeControlChars(description)}>{escapeControlChars(description)}</p>
          )}
          <EntrySource row={row} testId={`${id}-source`} />
        </div>
        {removable ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="shrink-0"
            data-testid={`${id}-remove`}
            aria-label={`Remove ${escapeControlChars(name)} from ${escapeControlChars(row.sourceLabel)}`}
            blocked={busy}
            onClick={onRemove}
          >
            {busy ? "Removing…" : "Remove"}
          </Button>
        ) : (
          <ReadOnlyMark testId={`${id}-read-only`} reason={linked ? LINKED_REASON : undefined} />
        )}
      </div>
      {failure}
    </li>
  );
}

export function PermissionsTab({ scope, overview, intent, onIntentDone }: PermissionsTabProps) {
  const read = useClaudeExtRead(scope, "permissions", api.listClaudeExtRules);
  const { data } = read;
  const changes = useSettingsChanges(scope, data?.context ?? null);
  const slot = useFormSlot<{ kind: "rule" | "folder" }>();
  const editable = overview?.supported !== false;
  useIntentTaken(intent, onIntentDone);

  const form = editable ? slot.form : null;
  const rowKeys = new Set([...(data?.rules.map(ruleRemoveKey) ?? []), ...(data?.folders.map(folderRemoveKey) ?? [])]);
  const { inForm, atRow, aboveList } = placeFailures(changes.failures, form, rowKeys);
  const reveal = (path: string) => void revealPath(path);
  const closeForm = () => {
    if (inForm) changes.dismiss(inForm);
    slot.close();
  };
  const add = (key: string, done: string, subject: ChangeSubject, run: () => Promise<ExtReply<ExtSettingsResult>>) => {
    if (form) void changes.change({ from: form, key, done, subject, run }).then((stored) => stored && slot.close(form));
  };
  const formProps = {
    allowed: allowedScopes(data?.context ?? null),
    scopeNotes: changes.scopeNotes,
    error: inForm && <SettingsFailureNotice failure={inForm} onReveal={reveal} testId={`${TEST_ID}-form-failure`} />,
    onCancel: closeForm,
  };

  return (
    <SettingsTabFrame
      testId={TEST_ID}
      what="rules and folders"
      read={read}
      supported={editable}
      failures={aboveList}
      onReveal={reveal}
      onDismiss={changes.dismiss}
      onRetry={() => void read.reload()}
    >
      {data && (
        <PermissionsView
          data={data}
          editable={editable}
          form={form?.kind ?? null}
          busy={changes.busy}
          rowFailures={rowNotices(atRow, reveal, changes.dismiss, `${TEST_ID}-failure`)}
          onToggleForm={(kind, opener) => (form?.kind === kind ? closeForm() : slot.open({ kind }, opener))}
          onRemoveRule={(row) => {
            const { behavior, rule, source } = row;
            if (!isSettingsTarget(source)) return;
            const key = ruleRemoveKey(row);
            const subject = { what: ruleSubject(behavior, rule), done: "removed" };
            void changes.change({ from: null, row: key, key, done: "Rule removed", subject, run: () => api.removeClaudeExtRule(scope, { behavior, rule, source }) });
          }}
          onRemoveFolder={(row) => {
            const { folder, source } = row;
            if (!isSettingsTarget(source)) return;
            const key = folderRemoveKey(row);
            const subject = { what: `The folder ${subjectText(folder)}`, done: "removed" };
            void changes.change({ from: null, row: key, key, done: "Folder removed", subject, run: () => api.removeClaudeExtFolder(scope, { folder, scope: source }) });
          }}
          ruleForm={
            <RuleForm
              {...formProps}
              busy={changes.busy("rule-add")}
              onSubmit={(request) =>
                add("rule-add", "Rule added", { what: ruleSubject(request.behavior, request.rule), done: "added" }, () => api.addClaudeExtRule(scope, request))}
            />
          }
          folderForm={
            <FolderForm
              {...formProps}
              busy={changes.busy("folder-add")}
              onSubmit={(request) =>
                add("folder-add", "Folder added", { what: `The folder ${subjectText(request.folder)}`, done: "added" }, () => api.addClaudeExtFolder(scope, request))}
            />
          }
        />
      )}
    </SettingsTabFrame>
  );
}

/** The notices of the failures drawn under their rows, by the row's remove key. */
export function rowNotices(
  atRow: ReadonlyMap<string, PlacedFailure>,
  onReveal: (path: string) => void,
  onDismiss: (failure: PlacedFailure) => void,
  testId: string,
): ReadonlyMap<string, ReactNode> {
  return new Map(
    [...atRow].map(([row, failure]) => [row, <SettingsFailureNotice failure={failure} onReveal={onReveal} onDismiss={() => onDismiss(failure)} testId={testId} />]),
  );
}

/** No slash command asks these two tabs for more than to be opened, so an intent is taken as soon as it is seen. */
export function useIntentTaken(intent: ClaudeExtTabProps["intent"], onIntentDone: () => void): void {
  useEffect(() => {
    if (intent) onIntentDone();
  }, [intent, onIntentDone]);
}
