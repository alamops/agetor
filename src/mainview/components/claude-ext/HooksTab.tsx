/**
 * The Hooks tab of the extensions manager (docs/plans/claude-mcp-plugins-parity.md §3.10): the hooks of Claude's settings files,
 * which can be changed here, and those of plugins and managed settings, which cannot. A hook runs on its own, so one is added or
 * changed only after a confirmation that shows it whole.
 */
import type { ReactNode } from "react";
import type { ExtConfigScope, ExtReply, ExtScope, ExtSettingsResult, HookEntry, HookRow, HooksResponse } from "../../../shared/claude-ext.ts";
import { escapeControlChars } from "../../../shared/terminal-text.ts";
import { Button } from "@/components/ui/button";
import { useConfirm, type ConfirmOptions } from "@/components/ui/confirm";
import { Notice } from "@/components/ui/notice";
import { api } from "@/lib/api";
import { useClaudeExtRead, type ClaudeExtTabProps } from "@/lib/claude-ext-store";
import { allowedScopes } from "@/lib/claude-ext-view";
import { BUSY_BUTTON_CLASS, revealPath, subjectText, type ChangeSubject } from "./common.tsx";
import { FOCUS_HOME } from "./focus-home.ts";
import { HookConfirmBody, HookForm, movedHookSecrets } from "./HookForm.tsx";
import {
  EntrySource,
  FORM_OPEN_REASON,
  isSettingsTarget,
  LINKED_REASON,
  linkedPaths,
  OwnEntriesNote,
  placeFailures,
  ReadOnlyMark,
  rowNotices,
  SectionHead,
  SettingsFailureNotice,
  settingsRowClass,
  SettingsTabFrame,
  stableKeys,
  useFormSlot,
  useIntentTaken,
  useSettingsChanges,
  type SettingsChanges,
} from "./PermissionsTab.tsx";

const TEST_ID = "claude-ext-hooks";

export type HooksTabProps = ClaudeExtTabProps;

/** The row as it was shown, masks included: the core compares it with what the file holds (`ext-changed`). */
const shownEntry = ({ event, matcher, config }: HookRow): HookEntry => ({ event, matcher, config });

export const hookRowKey = (row: HookRow): string => JSON.stringify([row.source, row.path, row.event, row.matcher, row.config]);
export const hookRemoveKey = (row: HookRow): string => `hook-remove:${hookRowKey(row)}`;
/** A save of that hook, or of a new one: two hooks' saves are not one busy state. */
export const hookSaveKey = (original: HookRow | null): string => `hook-save:${original ? hookRowKey(original) : "new"}`;

/** "The PreToolUse hook ./check.sh", for a change whose outcome nobody knows. */
const hookSubject = (event: string, text: string, done: string): ChangeSubject => ({
  what: `The ${subjectText(event, 40)} hook${text ? ` ${subjectText(text)}` : ""}`,
  done,
});

/**
 * Why hooks do not run while `disableAllHooks` is set. The organization's own may still run, as Claude counts them
 * (`managedStillRun`): none, some, or nobody said.
 */
export function allDisabledLine(managedStillRun: number | null): string {
  const head = "Hooks are switched off (disableAllHooks).";
  if (managedStillRun === 0) return `${head} They are listed here, and none of them runs.`;
  if (managedStillRun === null) return `${head} Your hooks are listed here and do not run. The organization’s may still run.`;
  return `${head} Your hooks are listed here and do not run. ${managedStillRun === 1 ? "One of your organization’s hooks still runs." : `${managedStillRun} of your organization’s hooks still run.`}`;
}

const POLICY_LINE = {
  managed: "Your organization’s policy lets only its own hooks run. Your hooks are listed here, but the policy keeps them from running.",
  plugins: "Your organization’s policy lets only its own hooks and those of plugins run. Your hooks are listed here, but the policy keeps them from running.",
} as const;

/** The hooks by event, in the catalog's order; events it does not have come last. Only events that have a hook. */
export function hooksByEvent({ hooks, events }: Pick<HooksResponse, "hooks" | "events">): { event: string; summary: string; rows: HookRow[] }[] {
  const names = new Set([...events.map((e) => e.name), ...hooks.map((h) => h.event)]);
  return [...names]
    .map((event) => ({ event, summary: events.find((e) => e.name === event)?.summary ?? "", rows: hooks.filter((h) => h.event === event) }))
    .filter((g) => g.rows.length > 0);
}

export interface HooksViewProps {
  data: HooksResponse;
  /** False: nothing can be added, changed or removed. */
  editable: boolean;
  /** What the open form is about; null when none is open. */
  formFor: { original: HookRow | null } | null;
  form: ReactNode;
  /** Removes that failed, each drawn under its row, by the row's remove key. */
  rowFailures?: ReadonlyMap<string, ReactNode>;
  busy(key: string): boolean;
  onToggleAdd(opener: HTMLElement): void;
  onEdit(row: HookRow, opener: HTMLElement): void;
  onRemove(row: HookRow): void;
}

export function HooksView({ data, editable, formFor, form, rowFailures, busy, onToggleAdd, onEdit, onRemove }: HooksViewProps) {
  const groups = hooksByEvent(data);
  const linked = linkedPaths(data.problems);
  return (
    <section className="min-w-0 space-y-3" aria-labelledby={`${TEST_ID}-title`}>
      <SectionHead
        titleId={`${TEST_ID}-title`}
        title="Hooks"
        note="What Claude runs by itself at certain moments of a session. A change reaches running sessions at once."
        addLabel="Add hook"
        addTestId={`${TEST_ID}-add`}
        open={formFor !== null && formFor.original === null}
        blocked={formFor !== null && formFor.original !== null}
        editable={editable}
        onToggle={onToggleAdd}
      />
      {data.allDisabled && (
        <Notice tone="warning" data-testid={`${TEST_ID}-all-disabled`}>
          {allDisabledLine(data.managedStillRun)}
        </Notice>
      )}
      <OwnEntriesNote rows={data.hooks} can="changed or removed" testId={`${TEST_ID}-own`} />
      {data.policyOnly && (
        <Notice tone="warning" data-testid={`${TEST_ID}-policy`} data-policy={data.policyOnly}>
          {POLICY_LINE[data.policyOnly]}
        </Notice>
      )}
      {formFor && form}
      {groups.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid={`${TEST_ID}-empty`}>
          No hooks yet.
        </p>
      ) : (
        groups.map(({ event, summary, rows }, g) => {
          const keys = stableKeys(rows, hookRowKey);
          return (
            <div key={event} role="group" aria-labelledby={`${TEST_ID}-event-${g}`} className="min-w-0 space-y-1" data-testid={`${TEST_ID}-group`} data-event={event}>
              <h4 id={`${TEST_ID}-event-${g}`} className="truncate text-xs font-medium text-foreground" title={escapeControlChars(event)}>
                {escapeControlChars(event)}
              </h4>
              {summary && <p className="text-2xs text-muted-foreground">{summary}</p>}
              <ul className="space-y-1">
                {rows.map((row, i) => (
                  <HookRowItem
                    key={keys[i]}
                    row={row}
                    editable={editable}
                    linked={row.path !== null && linked.has(row.path)}
                    formOpen={formFor !== null}
                    removing={busy(hookRemoveKey(row))}
                    failure={rowFailures?.get(hookRemoveKey(row)) ?? null}
                    onEdit={(opener) => onEdit(row, opener)}
                    onRemove={() => onRemove(row)}
                  />
                ))}
              </ul>
            </div>
          );
        })
      )}
    </section>
  );
}

function HookRowItem({ row, editable, linked, formOpen, removing, failure, onEdit, onRemove }: {
  row: HookRow;
  editable: boolean;
  /** Its file is read through a link. */
  linked: boolean;
  formOpen: boolean;
  removing: boolean;
  failure: ReactNode;
  onEdit(opener: HTMLElement): void;
  onRemove(): void;
}) {
  const text = escapeControlChars(row.text) || "(nothing to run)";
  const matcher = escapeControlChars(row.matcher);
  const id = `${TEST_ID}-row`;
  const canEdit = editable && row.actions.includes("edit");
  const canRemove = editable && row.actions.includes("remove");
  // The same hook can be in two files, or under two matchers: the buttons' names tell them apart.
  const name = `the ${escapeControlChars(row.event)} hook ${text}${matcher ? ` that matches ${matcher}` : ""} in ${escapeControlChars(row.sourceLabel)}`;
  return (
    <li {...FOCUS_HOME} data-testid={id} data-event={row.event} data-source={row.source} data-type={row.type} className={settingsRowClass(row.source)}>
      <div className="flex min-w-0 items-center justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="truncate font-mono text-xs text-foreground" title={text}>{text}</p>
          <p className="truncate text-2xs text-muted-foreground" title={matcher || undefined}>
            {escapeControlChars(row.type)}
            {matcher ? <> · matches <span className="font-mono">{matcher}</span></> : null}
          </p>
          <EntrySource row={row} testId={`${id}-source`} />
        </div>
        {canEdit || canRemove ? (
          <div className="flex shrink-0 gap-2">
            {canEdit && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={BUSY_BUTTON_CLASS}
                data-testid={`${id}-edit`}
                aria-label={`Edit ${name}`}
                aria-disabled={formOpen || undefined}
                title={formOpen ? FORM_OPEN_REASON : undefined}
                onClick={(e) => {
                  if (!formOpen) onEdit(e.currentTarget);
                }}
              >
                Edit
              </Button>
            )}
            {canRemove && (
              <Button type="button" size="sm" variant="outline" data-testid={`${id}-remove`} aria-label={`Remove ${name}`} blocked={removing} onClick={onRemove}>
                {removing ? "Removing…" : "Remove"}
              </Button>
            )}
          </div>
        ) : (
          <ReadOnlyMark testId={`${id}-read-only`} reason={linked ? LINKED_REASON : undefined} />
        )}
      </div>
      {failure}
    </li>
  );
}

export type HooksApi = Pick<typeof api, "addClaudeExtHook" | "updateClaudeExtHook" | "removeClaudeExtHook">;

/** What a hook runs, on one line, for a sentence about it. */
const mainTextOf = (config: Record<string, unknown>): string => {
  const main = config.command ?? config.prompt ?? config.url ?? config.tool;
  return typeof main === "string" ? main.split("\n")[0]! : "";
};

/**
 * Asks, then adds the hook or changes `form.original`. True once it is stored; false when the user said no, or it failed. A
 * stored secret the change sends elsewhere is named in the question, which then leaves Cancel focused.
 */
export async function saveHook(
  a: { scope: ExtScope; form: { original: HookRow | null }; entry: HookEntry; to: ExtConfigScope },
  deps: { confirm(opts: ConfirmOptions): Promise<boolean>; change: SettingsChanges["change"]; api: HooksApi },
): Promise<boolean> {
  const { scope, form, entry, to } = a;
  const { original } = form;
  let run: () => Promise<ExtReply<ExtSettingsResult>>;
  if (original === null) run = () => deps.api.addClaudeExtHook(scope, { ...entry, scope: to });
  else {
    const { source } = original;
    if (!isSettingsTarget(source)) return false;
    run = () => deps.api.updateClaudeExtHook(scope, { source, expect: shownEntry(original), next: entry });
  }
  const moved = original ? movedHookSecrets(original, entry) : null;
  const agreed = await deps.confirm({
    title: original ? "Save this hook?" : "Add this hook?",
    description: <HookConfirmBody entry={entry} path={original?.path ?? null} moved={moved} />,
    confirmLabel: original ? "Save hook" : "Add hook",
    ...(moved ? { variant: "destructive" as const } : {}),
  });
  const done = original ? "Hook saved" : "Hook added";
  const subject = hookSubject(entry.event, mainTextOf(entry.config), original ? "saved" : "added");
  return agreed && deps.change({ from: form, key: hookSaveKey(original), done, subject, run });
}

/** Nothing is asked: the hook stops running, and the toast puts it back. A failure is drawn under its row. */
export async function removeHook(scope: ExtScope, row: HookRow, deps: { change: SettingsChanges["change"]; api: HooksApi }): Promise<boolean> {
  const { source } = row;
  if (!isSettingsTarget(source)) return false;
  const key = hookRemoveKey(row);
  return deps.change({
    from: null,
    row: key,
    key,
    done: "Hook removed",
    subject: hookSubject(row.event, row.text, "removed"),
    run: () => deps.api.removeClaudeExtHook(scope, { source, expect: shownEntry(row) }),
  });
}

export function HooksTab(props: HooksTabProps) {
  return <HooksPanel {...props} confirm={useConfirm()} />;
}

/** The tab without the app's confirmation dialog, which needs a document. */
export function HooksPanel({ scope, overview, intent, onIntentDone, confirm }: HooksTabProps & { confirm(opts: ConfirmOptions): Promise<boolean> }) {
  const read = useClaudeExtRead(scope, "hooks", api.listClaudeExtHooks);
  const { data } = read;
  const changes = useSettingsChanges(scope, data?.context ?? null);
  const slot = useFormSlot<{ original: HookRow | null }>();
  const editable = overview?.supported !== false;
  useIntentTaken(intent, onIntentDone);

  const form = editable ? slot.form : null;
  const { inForm, atRow, aboveList } = placeFailures(changes.failures, form, new Set(data?.hooks.map(hookRemoveKey)));
  const reveal = (path: string) => void revealPath(path);
  const closeForm = () => {
    if (inForm) changes.dismiss(inForm);
    slot.close();
  };

  return (
    <SettingsTabFrame
      testId={TEST_ID}
      what="hooks"
      read={read}
      supported={editable}
      failures={aboveList}
      onReveal={reveal}
      onDismiss={changes.dismiss}
      onRetry={() => void read.reload()}
    >
      {data && (
        <HooksView
          data={data}
          editable={editable}
          formFor={form}
          busy={changes.busy}
          rowFailures={rowNotices(atRow, reveal, changes.dismiss, `${TEST_ID}-failure`)}
          onToggleAdd={(opener) => (form === null ? slot.open({ original: null }, opener) : closeForm())}
          onEdit={(original, opener) => slot.open({ original }, opener)}
          onRemove={(row) => void removeHook(scope, row, { change: changes.change, api })}
          form={
            form && (
              <HookForm
                key={form.original ? hookRowKey(form.original) : "new"}
                original={form.original}
                events={data.events}
                allowed={allowedScopes(data.context)}
                scopeNotes={changes.scopeNotes}
                busy={changes.busy(hookSaveKey(form.original))}
                error={inForm && <SettingsFailureNotice failure={inForm} onReveal={reveal} testId={`${TEST_ID}-form-failure`} />}
                onCancel={closeForm}
                onSubmit={(entry, to) => {
                  void saveHook({ scope, form, entry, to }, { confirm, change: changes.change, api }).then((stored) => stored && slot.close(form));
                }}
              />
            )
          }
        />
      )}
    </SettingsTabFrame>
  );
}
