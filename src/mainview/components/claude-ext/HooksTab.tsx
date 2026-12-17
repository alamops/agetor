/**
 * The Hooks tab of the extensions manager (docs/plans/claude-mcp-plugins-parity.md §3.10): the hooks of Claude's settings files,
 * which can be changed here, and those of plugins and managed settings, which cannot. A hook runs on its own, so one is added or
 * changed only after a confirmation that shows it whole.
 */
import type { ReactNode } from "react";
import type { ExtConfigScope, ExtScope, ExtSettingsResult, HookEntry, HookRow, HooksResponse } from "../../../shared/claude-ext.ts";
import { escapeControlChars } from "../../../shared/terminal-text.ts";
import { Button } from "@/components/ui/button";
import { useConfirm, type ConfirmOptions } from "@/components/ui/confirm";
import { Notice } from "@/components/ui/notice";
import { api } from "@/lib/api";
import { useClaudeExtRead, type ClaudeExtTabProps } from "@/lib/claude-ext-store";
import { allowedScopes } from "@/lib/claude-ext-view";
import { BUSY_BUTTON_CLASS, revealPath } from "./common.tsx";
import { FOCUS_HOME } from "./focus-home.ts";
import { HookConfirmBody, HookForm } from "./HookForm.tsx";
import {
  EntrySource,
  FORM_OPEN_REASON,
  isSettingsTarget,
  placeFailure,
  ReadOnlyMark,
  SectionHead,
  SettingsFailureNotice,
  SettingsTabFrame,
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
  busy(key: string): boolean;
  onToggleAdd(opener: HTMLElement): void;
  onEdit(row: HookRow, opener: HTMLElement): void;
  onRemove(row: HookRow): void;
}

export function HooksView({ data, editable, formFor, form, busy, onToggleAdd, onEdit, onRemove }: HooksViewProps) {
  const groups = hooksByEvent(data);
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
          Hooks are switched off (disableAllHooks). They are listed here, and none of them runs.
        </Notice>
      )}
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
        groups.map(({ event, summary, rows }, g) => (
          <div key={event} role="group" aria-labelledby={`${TEST_ID}-event-${g}`} className="min-w-0 space-y-1" data-testid={`${TEST_ID}-group`} data-event={event}>
            <h4 id={`${TEST_ID}-event-${g}`} className="truncate text-xs font-medium text-foreground" title={escapeControlChars(event)}>
              {escapeControlChars(event)}
            </h4>
            {summary && <p className="text-2xs text-muted-foreground">{summary}</p>}
            <ul className="space-y-1">
              {rows.map((row, i) => (
                <HookRowItem
                  key={`${hookRowKey(row)} ${i}`}
                  row={row}
                  editable={editable}
                  formOpen={formFor !== null}
                  removing={busy(`hook-remove:${hookRowKey(row)}`)}
                  onEdit={(opener) => onEdit(row, opener)}
                  onRemove={() => onRemove(row)}
                />
              ))}
            </ul>
          </div>
        ))
      )}
    </section>
  );
}

function HookRowItem({ row, editable, formOpen, removing, onEdit, onRemove }: {
  row: HookRow;
  editable: boolean;
  formOpen: boolean;
  removing: boolean;
  onEdit(opener: HTMLElement): void;
  onRemove(): void;
}) {
  const text = escapeControlChars(row.text) || "(nothing to run)";
  const matcher = escapeControlChars(row.matcher);
  const id = `${TEST_ID}-row`;
  const canEdit = editable && row.actions.includes("edit");
  const canRemove = editable && row.actions.includes("remove");
  return (
    <li
      {...FOCUS_HOME}
      data-testid={id}
      data-event={row.event}
      data-source={row.source}
      data-type={row.type}
      className="flex min-w-0 items-center justify-between gap-3 rounded-md border border-border px-3 py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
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
              aria-label={`Edit ${text}`}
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
            <Button type="button" size="sm" variant="outline" data-testid={`${id}-remove`} aria-label={`Remove ${text}`} blocked={removing} onClick={onRemove}>
              {removing ? "Removing…" : "Remove"}
            </Button>
          )}
        </div>
      ) : (
        <ReadOnlyMark testId={`${id}-read-only`} />
      )}
    </li>
  );
}

export type HooksApi = Pick<typeof api, "addClaudeExtHook" | "updateClaudeExtHook" | "removeClaudeExtHook">;

/** Asks, then adds the hook or changes `form.original`. True once it is stored; false when the user said no, or it failed. */
export async function saveHook(
  a: { scope: ExtScope; form: { original: HookRow | null }; entry: HookEntry; to: ExtConfigScope },
  deps: { confirm(opts: ConfirmOptions): Promise<boolean>; change: SettingsChanges["change"]; api: HooksApi },
): Promise<boolean> {
  const { scope, form, entry, to } = a;
  const { original } = form;
  let run: () => Promise<ExtSettingsResult>;
  if (original === null) run = () => deps.api.addClaudeExtHook(scope, { ...entry, scope: to });
  else {
    const { source } = original;
    if (!isSettingsTarget(source)) return false;
    run = () => deps.api.updateClaudeExtHook(scope, { source, expect: shownEntry(original), next: entry });
  }
  const agreed = await deps.confirm({
    title: original ? "Save this hook?" : "Add this hook?",
    description: <HookConfirmBody entry={entry} path={original?.path ?? null} />,
    confirmLabel: original ? "Save hook" : "Add hook",
  });
  return agreed && deps.change({ from: form, key: "hook-save", done: original ? "Hook saved" : "Hook added", run });
}

/** Nothing is asked: the hook stops running, and the toast puts it back. */
export async function removeHook(scope: ExtScope, row: HookRow, deps: { change: SettingsChanges["change"]; api: HooksApi }): Promise<boolean> {
  const { source } = row;
  if (!isSettingsTarget(source)) return false;
  return deps.change({
    from: null,
    key: `hook-remove:${hookRowKey(row)}`,
    done: "Hook removed",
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
  const { inForm, aboveList } = placeFailure(changes.failure, form);
  const reveal = (path: string) => void revealPath(path);
  const closeForm = () => {
    if (inForm) changes.clearFailure();
    slot.close();
  };

  return (
    <SettingsTabFrame
      testId={TEST_ID}
      what="hooks"
      read={read}
      supported={editable}
      failure={aboveList}
      onReveal={reveal}
      onDismiss={changes.clearFailure}
      onRetry={() => void read.reload()}
    >
      {data && (
        <HooksView
          data={data}
          editable={editable}
          formFor={form}
          busy={changes.busy}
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
                busy={changes.busy("hook-save")}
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
