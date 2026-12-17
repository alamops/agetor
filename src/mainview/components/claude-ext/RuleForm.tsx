/**
 * The two forms of the Permissions tab: a permission rule and an extra folder. What was typed stays until the change is stored;
 * what a rule may look like is checked by the core, whose sentence comes back in `error`.
 */
import { useState, type FormEvent, type ReactNode } from "react";
import type { ExtConfigScope, FolderAddRequest, RuleAddRequest, RuleBehavior } from "../../../shared/claude-ext.ts";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, Label } from "@/components/ui/field";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { ExtTextField } from "./fields.tsx";
import { ScopePicker, scopeChoice } from "./ScopePicker.tsx";

/** In the order the tab lists them. */
export const RULE_BEHAVIORS: readonly { value: RuleBehavior; label: string; description: string }[] = [
  { value: "allow", label: "Allow", description: "Claude does this without asking." },
  { value: "ask", label: "Ask", description: "Claude asks first, every time." },
  { value: "deny", label: "Deny", description: "Claude never does this." },
];

interface SettingsFormProps {
  /** Where the entry can be kept from here (`allowedScopes`). */
  allowed: readonly ExtConfigScope[];
  /** The change is being made. */
  busy: boolean;
  /** Why the last try failed, ready to show. */
  error?: ReactNode;
  onCancel(): void;
}

/* ── A rule ─────────────────────────────────────────────────────────────── */

export interface RuleDraft {
  behavior: RuleBehavior;
  rule: string;
  /** Null until the user picked one. */
  scope: ExtConfigScope | null;
}
export const EMPTY_RULE: RuleDraft = { behavior: "allow", rule: "", scope: null };

/** The request, or null while there is nothing to add. */
export function ruleRequest(draft: RuleDraft, allowed: readonly ExtConfigScope[]): RuleAddRequest | null {
  const rule = draft.rule.trim();
  return rule ? { behavior: draft.behavior, rule, scope: scopeChoice(draft.scope, allowed) } : null;
}

export interface RuleFormViewProps extends SettingsFormProps {
  draft: RuleDraft;
  /** The user tried to add it as it is: say what is missing. */
  tried: boolean;
  onChange(patch: Partial<RuleDraft>): void;
  onSubmit(): void;
}

export function RuleFormView({ draft, tried, allowed, busy, error, onChange, onSubmit, onCancel }: RuleFormViewProps) {
  return (
    <FormShell testId="claude-ext-permissions-rule-form" title="Add a rule" submitLabel="Add rule" busy={busy} error={error} onSubmit={onSubmit} onCancel={onCancel}>
      <Field>
        {/* A radiogroup is named through `aria-labelledby`: a label's `htmlFor` cannot point at one. */}
        <Label id="claude-ext-rule-behavior-label" className="block">What Claude does</Label>
        <SegmentedControl
          aria-labelledby="claude-ext-rule-behavior-label"
          testId="claude-ext-permissions-rule-behavior"
          size="sm"
          value={draft.behavior}
          disabled={busy}
          onChange={(v) => onChange({ behavior: v as RuleBehavior })}
          items={RULE_BEHAVIORS.map((b) => ({ value: b.value, label: b.label, title: b.description, testId: `claude-ext-permissions-rule-behavior-${b.value}` }))}
        />
        <FieldDescription>{RULE_BEHAVIORS.find((b) => b.value === draft.behavior)?.description}</FieldDescription>
      </Field>
      <ExtTextField
        label="Rule"
        mono
        autoFocus
        required
        value={draft.rule}
        locked={busy}
        onChange={(rule) => onChange({ rule })}
        placeholder="Bash(npm test *)"
        description="A tool, or a tool with a pattern: Bash(npm test *), Edit(src/**), WebFetch(domain:example.com), mcp__my-server."
        error={tried && !draft.rule.trim() ? "Write the rule first." : null}
        testId="claude-ext-permissions-rule-text"
      />
      <ScopePicker
        value={draft.scope}
        allowed={allowed}
        disabled={busy}
        onChange={(scope) => onChange({ scope })}
        testId="claude-ext-permissions-rule-scope"
      />
    </FormShell>
  );
}

export interface RuleFormProps extends SettingsFormProps {
  onSubmit(request: RuleAddRequest): void;
}

export function RuleForm({ onSubmit, ...rest }: RuleFormProps) {
  const [draft, setDraft] = useState(EMPTY_RULE);
  const [tried, setTried] = useState(false);
  return (
    <RuleFormView
      {...rest}
      draft={draft}
      tried={tried}
      onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))}
      onSubmit={() => {
        setTried(true);
        const request = ruleRequest(draft, rest.allowed);
        if (request) onSubmit(request);
      }}
    />
  );
}

/* ── An extra folder ────────────────────────────────────────────────────── */

export interface FolderDraft {
  folder: string;
  scope: ExtConfigScope | null;
}
export const EMPTY_FOLDER: FolderDraft = { folder: "", scope: null };

export function folderRequest(draft: FolderDraft, allowed: readonly ExtConfigScope[]): FolderAddRequest | null {
  const folder = draft.folder.trim();
  return folder ? { folder, scope: scopeChoice(draft.scope, allowed) } : null;
}

export interface FolderFormViewProps extends SettingsFormProps {
  draft: FolderDraft;
  tried: boolean;
  onChange(patch: Partial<FolderDraft>): void;
  onSubmit(): void;
}

export function FolderFormView({ draft, tried, allowed, busy, error, onChange, onSubmit, onCancel }: FolderFormViewProps) {
  return (
    <FormShell testId="claude-ext-permissions-folder-form" title="Add a folder" submitLabel="Add folder" busy={busy} error={error} onSubmit={onSubmit} onCancel={onCancel}>
      <ExtTextField
        label="Folder"
        mono
        autoFocus
        required
        value={draft.folder}
        locked={busy}
        onChange={(folder) => onChange({ folder })}
        placeholder="/path/to/folder"
        description="Claude may work in it beside the task’s own folder."
        error={tried && !draft.folder.trim() ? "Write the folder’s path first." : null}
        testId="claude-ext-permissions-folder-path"
      />
      <ScopePicker
        value={draft.scope}
        allowed={allowed}
        disabled={busy}
        onChange={(scope) => onChange({ scope })}
        testId="claude-ext-permissions-folder-scope"
      />
    </FormShell>
  );
}

export interface FolderFormProps extends SettingsFormProps {
  onSubmit(request: FolderAddRequest): void;
}

export function FolderForm({ onSubmit, ...rest }: FolderFormProps) {
  const [draft, setDraft] = useState(EMPTY_FOLDER);
  const [tried, setTried] = useState(false);
  return (
    <FolderFormView
      {...rest}
      draft={draft}
      tried={tried}
      onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))}
      onSubmit={() => {
        setTried(true);
        const request = folderRequest(draft, rest.allowed);
        if (request) onSubmit(request);
      }}
    />
  );
}

/* ── What the tab's forms share (the hook form too) ─────────────────────── */

export interface FormShellProps {
  testId: string;
  title: string;
  submitLabel: string;
  busy: boolean;
  error?: ReactNode;
  onSubmit(): void;
  onCancel(): void;
  children: ReactNode;
}

/** A form inside the tab. `data-ext-form` marks it for `useFormSlot`, which gives the focus back when it closes. */
export function FormShell({ testId, title, submitLabel, busy, error, onSubmit, onCancel, children }: FormShellProps) {
  return (
    <form
      data-ext-form=""
      // The fields say what is wrong themselves.
      noValidate
      data-testid={testId}
      aria-label={title}
      aria-busy={busy || undefined}
      className="min-w-0 space-y-3 rounded-md border border-border bg-muted/20 p-3"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (!busy) onSubmit();
      }}
    >
      <div className="text-xs font-medium text-foreground">{title}</div>
      {children}
      {error}
      <div className="flex justify-end gap-2">
        {/* Never off: closing the form while its change is under way cancels nothing. */}
        <Button type="button" size="sm" variant="ghost" data-testid={`${testId}-cancel`} onClick={onCancel}>
          {busy ? "Close" : "Cancel"}
        </Button>
        <Button type="submit" size="sm" data-testid={`${testId}-submit`} blocked={busy}>
          {busy ? "Saving…" : submitLabel}
        </Button>
      </div>
    </form>
  );
}
