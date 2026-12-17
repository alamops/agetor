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
  ExtContext,
  ExtFileProblem,
  ExtOk,
  ExtScope,
  ExtSettingsResult,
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
  runClaudeExtAction,
  useClaudeExt,
  useClaudeExtRead,
  type ClaudeExtReadState,
  type ClaudeExtTabProps,
} from "@/lib/claude-ext-store";
import { allowedScopes, PROJECT_ACCESS_NOTE } from "@/lib/claude-ext-view";
import { cn } from "@/lib/utils";
import { BUSY_BUTTON_CLASS, errorText, failureTitle, freeText, readErrorText, revealPath, settingsFileOf, toastFailure, useMountedRef } from "./common.tsx";
import { FOCUS_HOME } from "./focus-home.ts";
import { FolderForm, RULE_BEHAVIORS, RuleForm } from "./RuleForm.tsx";

/* ── Changing a settings file ───────────────────────────────────────────── */

/** Why a change did not work: what the request failed with, which `common.tsx` words. */
export interface SettingsFailure {
  error: unknown;
}

/** Over a refused change, in a toast and above a list or form. `failureTitle` replaces it where nobody knows. */
const NOT_CHANGED = "Claude’s settings were not changed";

/** The message of a stored change. `accountLabel` is asked for the stack's first account only. */
export function changeNotice(
  result: ExtSettingsResult,
  done: string,
  accountLabel: (harnessId: string) => string,
): { title: string; description?: string; backupId: string | null } {
  const parts = [
    result.mirrored === false && result.writeAccount !== null
      ? `Kept on ${escapeControlChars(accountLabel(result.writeAccount))}; this stack does not copy rules and hooks.`
      : null,
    result.note ? freeText(result.note) : null,
  ].filter((p): p is string => p !== null);
  return {
    title: result.changed ? done : "The file already says so. Nothing was changed.",
    ...(parts.length > 0 ? { description: parts.join(" ") } : {}),
    backupId: result.backupId,
  };
}

/** What a change reaches outside the store. */
export interface SettingsPorts {
  toast: Pick<typeof toast, "success" | "error">;
  undo(scope: ExtScope, backupId: string): Promise<ExtOk>;
  reveal(path: string): Promise<{ revealed: boolean }>;
}
const appPorts: SettingsPorts = {
  toast,
  undo: (scope, backupId) => api.undoClaudeExtSettings(scope, backupId),
  reveal: (path) => api.revealPath({ path }),
};

/** Long enough to read what was done and decide against it. */
const UNDO_TOAST_MS = 10_000;

async function undoSettingsChange(scope: ExtScope, backupId: string, ports: SettingsPorts): Promise<void> {
  try {
    await runClaudeExtAction({ scope, key: `settings-undo:${backupId}`, run: () => ports.undo(scope, backupId) });
    ports.toast.success("Undone");
  } catch (e) {
    toastFailure("Could not undo", e, ports);
  }
}

export interface SettingsChange {
  scope: ExtScope;
  /** `runClaudeExtAction`'s key. */
  key: string;
  run: () => Promise<ExtSettingsResult>;
  /** "Rule added". */
  done: string;
  accountLabel: (harnessId: string) => string;
}

/** Makes one change and says so, with an Undo. Null when it is stored; a failure is the caller's to show. */
export async function makeSettingsChange(change: SettingsChange, ports: SettingsPorts = appPorts): Promise<SettingsFailure | null> {
  let result: ExtSettingsResult;
  try {
    result = await runClaudeExtAction({ scope: change.scope, key: change.key, run: change.run });
  } catch (error) {
    return { error };
  }
  const { title, description, backupId } = changeNotice(result, change.done, change.accountLabel);
  ports.toast.success(title, {
    ...(description === undefined ? {} : { description }),
    ...(backupId === null
      ? {}
      : { duration: UNDO_TOAST_MS, action: { label: "Undo", onClick: () => void undoSettingsChange(change.scope, backupId, ports) } }),
  });
  return null;
}

/** The label of the stack's first account, where it is not the one this tab is about and a change would stay on it. */
function useFirstAccountLabel(context: ExtContext | null): (harnessId: string) => string {
  const stack = context?.stack;
  const wanted = stack && !stack.mirrorsSettings && stack.writeAccount !== context.harnessId ? stack.writeAccount : null;
  const labels = useRef(new Map<string, string>());
  useEffect(() => {
    if (wanted === null || labels.current.has(wanted)) return;
    api.listHarnesses().then(
      ({ harnesses }) => {
        for (const h of harnesses) labels.current.set(h.id, h.label);
      },
      () => {
        // The account's id is shown instead.
      },
    );
  }, [wanted]);
  if (context) labels.current.set(context.harnessId, context.harnessLabel);
  return (id) => labels.current.get(id) ?? id;
}

export interface SettingsChanges {
  /** Why the last change failed, and the form it came from (null: a row's button). */
  failure: (SettingsFailure & { from: object | null }) | null;
  clearFailure(): void;
  busy(key: string): boolean;
  /** True when it was stored. A second call for a key that is still under way does nothing. */
  change(a: Pick<SettingsChange, "key" | "run" | "done"> & { from: object | null }): Promise<boolean>;
}

export function useSettingsChanges(scope: ExtScope, context: ExtContext | null): SettingsChanges {
  const store = useClaudeExt();
  const accountLabel = useFirstAccountLabel(context);
  const [failure, setFailure] = useState<SettingsChanges["failure"]>(null);
  const mounted = useMountedRef();
  return {
    failure,
    clearFailure: () => setFailure(null),
    busy: (key) => isClaudeExtBusy(store, scope, key),
    async change({ from, ...change }) {
      // Not from `store`: two clicks can come before it is drawn again.
      if (isClaudeExtBusy(getClaudeExtState(), scope, change.key)) return false;
      setFailure(null);
      const failed = await makeSettingsChange({ scope, accountLabel, ...change });
      if (failed && mounted.current) setFailure({ ...failed, from });
      else if (failed) toastFailure(NOT_CHANGED, failed.error);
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

/** A failure belongs in the form it came from while that is open, and above the list otherwise: it is never dropped. */
export function placeFailure<T extends { from: object | null }>(failure: T | null, form: object | null): { inForm: T | null; aboveList: T | null } {
  const inForm = failure !== null && failure.from !== null && failure.from === form;
  return { inForm: inForm ? failure : null, aboveList: inForm ? null : failure };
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
  return (
    <Notice tone="danger" data-testid={testId}>
      <p className="break-words font-medium">{failureTitle(NOT_CHANGED, failure.error)}</p>
      <p className="whitespace-pre-line break-words">{message}</p>
      {/* The message comes from the core and names the file; a path it left out is not kept from the user. */}
      {path !== null && !message.includes(path) && <p className="break-all font-mono text-2xs">{path}</p>}
      {(path !== null || onDismiss) && (
        <div className="flex flex-wrap gap-2">
          {path !== null && (
            <Button type="button" size="sm" variant="outline" data-testid={`${testId}-reveal`} title={path} onClick={() => onReveal(path)}>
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
  "ext-settings-symlink": (path) => `${path} is a symbolic link, and Agetor does not edit through links. Edit the file it points to.`,
};

export interface SettingsTabFrameProps {
  /** Starts every test id of the tab. */
  testId: string;
  /** What the list holds, in a sentence: "rules and folders". */
  what: string;
  read: ClaudeExtReadState<{ context: ExtContext; problems: ExtFileProblem[] }>;
  /** False: the task's session was started by an older build, and nothing is changed from here. */
  supported: boolean;
  /** Of a change made in the list, not in a form. */
  failure: SettingsFailure | null;
  onReveal(path: string): void;
  onDismiss(): void;
  onRetry(): void;
  /** Drawn once there is a list. */
  children: ReactNode;
}

export function SettingsTabFrame({ testId, what, read, supported, failure, onReveal, onDismiss, onRetry, children }: SettingsTabFrameProps) {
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
      {failure && <SettingsFailureNotice failure={failure} onReveal={onReveal} onDismiss={onDismiss} testId={`${testId}-failure`} />}
      {data?.problems.map((p) => (
        <Notice
          key={`${p.code} ${p.path}`}
          tone="warning"
          data-testid={`${testId}-problem`}
          data-path={p.path}
          action={
            <Button type="button" size="sm" variant="outline" data-testid={`${testId}-problem-reveal`} title={p.path} onClick={() => onReveal(p.path)}>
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
  source === "user" || source === "local" || source === "local-worktree" || source === "project";

/** Whose settings it is in and the file, on one line. */
export function EntrySource({ row, testId }: { row: { sourceLabel: string; path: string | null }; testId: string }) {
  const text = [row.sourceLabel, row.path].filter(Boolean).map((t) => escapeControlChars(t!)).join(" · ");
  return (
    <p className="truncate text-2xs text-muted-foreground" title={text} data-testid={testId}>
      {text}
    </p>
  );
}

/** Where a row's buttons would be, for one that nobody can change here. */
export function ReadOnlyMark({ testId }: { testId: string }) {
  return (
    <span className="shrink-0 rounded-full border border-border px-2 py-0.5 text-2xs text-muted-foreground" data-testid={testId}>
      Read-only
    </span>
  );
}

/* ── The tab ────────────────────────────────────────────────────────────── */

const TEST_ID = "claude-ext-permissions";

export type PermissionsTabProps = ClaudeExtTabProps;

export const ruleRemoveKey = (r: RuleRow): string => `rule-remove:${r.source}:${r.behavior}:${r.rule}`;
export const folderRemoveKey = (f: FolderRow): string => `folder-remove:${f.source}:${f.folder}`;

export interface PermissionsViewProps {
  data: RulesResponse;
  /** False: nothing can be added or removed. */
  editable: boolean;
  /** The open form, drawn under its own button. */
  form: "rule" | "folder" | null;
  ruleForm: ReactNode;
  folderForm: ReactNode;
  busy(key: string): boolean;
  onToggleForm(form: "rule" | "folder", opener: HTMLElement): void;
  onRemoveRule(row: RuleRow): void;
  onRemoveFolder(row: FolderRow): void;
}

export function PermissionsView(p: PermissionsViewProps) {
  const { rules, folders, managedOnly } = p.data;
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
                        key={`${ruleRemoveKey(r)} ${i}`}
                        kind="rule"
                        text={r.rule}
                        description={r.description}
                        row={r}
                        data={{ "data-rule": r.rule, "data-behavior": r.behavior }}
                        removable={p.editable && r.actions.includes("remove")}
                        busy={p.busy(ruleRemoveKey(r))}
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
                key={`${folderRemoveKey(f)} ${i}`}
                kind="folder"
                text={f.folder}
                row={f}
                data={{ "data-folder": f.folder }}
                removable={p.editable && f.actions.includes("remove")}
                busy={p.busy(folderRemoveKey(f))}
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

function EntryRow({ kind, text, description, row, data, removable, busy, onRemove }: {
  kind: "rule" | "folder";
  text: string;
  description?: string;
  row: RuleRow | FolderRow;
  data: Record<`data-${string}`, string>;
  removable: boolean;
  busy: boolean;
  onRemove(): void;
}) {
  const id = `${TEST_ID}-${kind}`;
  // From a file anybody may have written: a character that hides or reorders text is written out.
  const shown = escapeControlChars(text);
  return (
    <li
      {...FOCUS_HOME}
      data-testid={id}
      data-source={row.source}
      {...data}
      className="flex min-w-0 items-center justify-between gap-3 rounded-md border border-border px-3 py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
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
          aria-label={`Remove ${shown}`}
          blocked={busy}
          onClick={onRemove}
        >
          {busy ? "Removing…" : "Remove"}
        </Button>
      ) : (
        <ReadOnlyMark testId={`${id}-read-only`} />
      )}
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
  const { inForm, aboveList } = placeFailure(changes.failure, form);
  const reveal = (path: string) => void revealPath(path);
  const closeForm = () => {
    if (inForm) changes.clearFailure();
    slot.close();
  };
  const add = (key: string, done: string, run: () => Promise<ExtSettingsResult>) => {
    if (form) void changes.change({ from: form, key, done, run }).then((stored) => stored && slot.close(form));
  };
  const formProps = {
    allowed: allowedScopes(data?.context ?? null),
    error: inForm && <SettingsFailureNotice failure={inForm} onReveal={reveal} testId={`${TEST_ID}-form-failure`} />,
    onCancel: closeForm,
  };

  return (
    <SettingsTabFrame
      testId={TEST_ID}
      what="rules and folders"
      read={read}
      supported={editable}
      failure={aboveList}
      onReveal={reveal}
      onDismiss={changes.clearFailure}
      onRetry={() => void read.reload()}
    >
      {data && (
        <PermissionsView
          data={data}
          editable={editable}
          form={form?.kind ?? null}
          busy={changes.busy}
          onToggleForm={(kind, opener) => (form?.kind === kind ? closeForm() : slot.open({ kind }, opener))}
          onRemoveRule={(row) => {
            const { behavior, rule, source } = row;
            if (!isSettingsTarget(source)) return;
            void changes.change({ from: null, key: ruleRemoveKey(row), done: "Rule removed", run: () => api.removeClaudeExtRule(scope, { behavior, rule, source }) });
          }}
          onRemoveFolder={(row) => {
            const { folder, source } = row;
            if (!isSettingsTarget(source)) return;
            void changes.change({ from: null, key: folderRemoveKey(row), done: "Folder removed", run: () => api.removeClaudeExtFolder(scope, { folder, scope: source }) });
          }}
          ruleForm={
            <RuleForm {...formProps} busy={changes.busy("rule-add")} onSubmit={(request) => add("rule-add", "Rule added", () => api.addClaudeExtRule(scope, request))} />
          }
          folderForm={
            <FolderForm {...formProps} busy={changes.busy("folder-add")} onSubmit={(request) => add("folder-add", "Folder added", () => api.addClaudeExtFolder(scope, request))} />
          }
        />
      )}
    </SettingsTabFrame>
  );
}

/** No slash command asks these two tabs for more than to be opened, so an intent is taken as soon as it is seen. */
export function useIntentTaken(intent: ClaudeExtTabProps["intent"], onIntentDone: () => void): void {
  useEffect(() => {
    if (intent) onIntentDone();
  }, [intent, onIntentDone]);
}
