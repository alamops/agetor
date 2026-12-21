import { useId, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel, Label, fieldDescriptionId } from "@/components/ui/field";
import { Notice } from "@/components/ui/notice";
import { Picker } from "@/components/ui/picker";
import { SegmentedControl } from "@/components/ui/segmented-control";
import type { PluginOption, PluginOptionValue } from "../../../shared/claude-ext.ts";
import { escapeControlChars } from "../../../shared/terminal-text.ts";
import { subjectText } from "./common.tsx";
import { ExtSecretField, ExtTextField } from "./fields.tsx";
import { RequestError } from "./ServerForm.tsx";

/** What was typed or picked, by option key. An option that is not in it was not touched. */
export type OptionsDraft = Readonly<Record<string, string | boolean>>;

/** The core sends an option that takes several values as one line of text; a list is shown as one all the same. */
const lineOf = (value: PluginOptionValue | undefined): string => (value === undefined ? "" : Array.isArray(value) ? value.join(", ") : String(value));
const drafted = (draft: OptionsDraft, key: string): string | boolean | undefined => (Object.hasOwn(draft, key) ? draft[key] : undefined);

/**
 * What to send: the options whose value changed, the saved ones to clear, and what is wrong with the others. A secret that is left
 * empty is not sent, so the saved one stays; "Clear" is the way to take it away. An optional value that is emptied is sent as "",
 * which clears it. An option is never both set and cleared: one in `cleared` is cleared whatever was typed, and only a saved one
 * is (there is nothing else to take away).
 */
export function optionChanges(
  options: readonly PluginOption[],
  draft: OptionsDraft,
  cleared: ReadonlySet<string> = new Set(),
): { values: Record<string, PluginOptionValue>; clear: string[]; errors: Record<string, string> } {
  // No prototype: a key comes from the plugin and can be "__proto__".
  const values = Object.create(null) as Record<string, PluginOptionValue>;
  const errors = Object.create(null) as Record<string, string>;
  const clear: string[] = [];
  for (const o of options) {
    // A required one may be cleared too: the answer then says it needs a value again.
    if (cleared.has(o.key) && o.configured) {
      clear.push(o.key);
      continue;
    }
    const typed = drafted(draft, o.key);
    const missing = o.required && o.default === undefined;
    if (typed === undefined || (o.sensitive && typed === "")) {
      if (missing && !o.configured) errors[o.key] = "This needs a value.";
      continue;
    }
    if (typeof typed === "boolean") {
      if (typed !== o.value) values[o.key] = typed;
      continue;
    }
    if (typed.trim() === "") {
      if (missing) errors[o.key] = "This needs a value.";
      else if (o.configured) values[o.key] = "";
      continue;
    }
    if (o.type === "number") {
      const n = Number(typed);
      if (!Number.isFinite(n)) errors[o.key] = "This has to be a number.";
      else if (n !== o.value) values[o.key] = n;
      continue;
    }
    if (o.sensitive || typed !== lineOf(o.value) || !o.configured) values[o.key] = typed;
  }
  return { values, clear, errors };
}

export type PluginOptionsState =
  | { state: "loading" }
  | { state: "ready"; options: PluginOption[] }
  | { state: "failed"; error: string };

export interface PluginOptionsFormProps {
  id: string;
  options: PluginOptionsState;
  saving: boolean;
  /** What the last save failed with; null when it did not. */
  error: unknown;
  onSave: (values: Record<string, PluginOptionValue>, clear: string[]) => void;
  onReadAgain: () => void;
  onClose: () => void;
}

/** The inside of the dialog. `initialDraft` is for tests. */
export function PluginOptionsBody({ id, options, saving, error, onSave, onReadAgain, onClose, titleId, initialDraft = {} }: PluginOptionsFormProps & { titleId: string; initialDraft?: OptionsDraft }) {
  const [draft, setDraft] = useState<OptionsDraft>(initialDraft);
  const [cleared, setCleared] = useState<ReadonlySet<string>>(new Set());
  const [tried, setTried] = useState(false);
  const rows = options.state === "ready" ? options.options : [];
  const { values, clear, errors } = optionChanges(rows, draft, cleared);
  const unchanged = Object.keys(values).length === 0 && clear.length === 0;
  const invalid = Object.keys(errors).length > 0;
  const name = escapeControlChars(id);
  return (
    <form
      data-testid="claude-ext-plugins-options"
      // Inherited by the labels, which a plugin writes and `fields.tsx` does not wrap.
      className="space-y-3 break-words"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        setTried(true);
        if (!saving && !invalid && !unchanged) onSave(values, clear);
      }}
    >
      <h2 id={titleId} title={name} className="line-clamp-3 break-all text-sm font-semibold">Options of “{name}”</h2>
      {options.state === "loading" ? <p role="status" className="text-xs text-muted-foreground">Reading the options…</p> : null}
      {options.state === "failed" ? (
        <Notice tone="danger" className="break-words" data-testid="claude-ext-plugins-options-failed" action={<Button type="button" size="sm" variant="ghost" onClick={onReadAgain}>Try again</Button>}>
          <p className="font-medium">The options could not be read</p>
          <p className="whitespace-pre-line">{options.error}</p>
        </Notice>
      ) : null}
      {options.state === "ready" && rows.length === 0 ? <p className="text-xs text-muted-foreground">This plugin has no options.</p> : null}
      {rows.map((o) => (
        <OptionField
          key={o.key}
          option={o}
          draft={drafted(draft, o.key)}
          cleared={cleared.has(o.key)}
          onChange={(value) => {
            // What is typed is set, so it is no longer cleared.
            setCleared((c) => withoutKey(c, o.key));
            setDraft((d) => ({ ...d, [o.key]: value }));
          }}
          onClear={(on) => {
            setCleared((c) => (on ? new Set(c).add(o.key) : withoutKey(c, o.key)));
            setDraft((d) => withoutDraft(d, o.key));
          }}
          // An option nobody touched is not called wrong before the user tried to save.
          error={tried || drafted(draft, o.key) !== undefined ? (errors[o.key] ?? null) : null}
          disabled={saving}
        />
      ))}
      {error != null ? (
        <RequestError title="The options were not saved" error={error} subject={{ what: `The options of “${subjectText(id)}”`, done: "saved" }} testId="claude-ext-plugins-options-error" />
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {rows.length > 0 ? (
          <p role="status" className="min-w-0 flex-1 text-2xs text-muted-foreground">
            {saving ? "Saving…" : tried && invalid ? "Some options need your attention." : unchanged && !invalid ? "Nothing was changed yet." : ""}
          </p>
        ) : null}
        <Button type="button" size="sm" variant="outline" onClick={onClose} data-testid="claude-ext-plugins-options-cancel">
          {saving || rows.length === 0 ? "Close" : "Cancel"}
        </Button>
        {rows.length > 0 ? (
          <Button type="submit" size="sm" blocked={saving || (unchanged && !invalid)} data-testid="claude-ext-plugins-options-save">Save options</Button>
        ) : null}
      </div>
    </form>
  );
}

const withoutKey = (set: ReadonlySet<string>, key: string): ReadonlySet<string> => {
  if (!set.has(key)) return set;
  const next = new Set(set);
  next.delete(key);
  return next;
};
const withoutDraft = (draft: OptionsDraft, key: string): OptionsDraft => {
  const next = Object.assign(Object.create(null), draft) as Record<string, string | boolean>;
  delete next[key];
  return next;
};

/** A saved value can be taken away, a secret one too, whose value is never shown. */
function ClearSaved({ label, testId, cleared, disabled, onClear }: { label: string; testId: string; cleared: boolean; disabled: boolean; onClear: (on: boolean) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {cleared ? (
        <p role="status" className="min-w-0 flex-1 text-2xs text-warning" data-testid={`${testId}-cleared`}>Its saved value is cleared when you save.</p>
      ) : null}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="h-6 px-2 text-2xs"
        blocked={disabled}
        aria-label={cleared ? `Keep the saved value of ${label}` : `Clear the saved value of ${label}`}
        onClick={() => onClear(!cleared)}
        data-testid={`${testId}-${cleared ? "keep" : "clear"}`}
      >
        {cleared ? "Keep it" : "Clear"}
      </Button>
    </div>
  );
}

function OptionField({ option: o, draft, cleared, onChange, onClear, error, disabled }: {
  option: PluginOption;
  draft: string | boolean | undefined;
  /** Its saved value goes when the form is saved. */
  cleared: boolean;
  onChange: (value: string | boolean) => void;
  onClear: (on: boolean) => void;
  error: string | null;
  disabled: boolean;
}) {
  const controlId = `claude-ext-option-${useId()}`;
  const label = escapeControlChars(o.label, true);
  const testId = `claude-ext-plugins-option-${o.key}`;
  const clearing = o.configured ? <ClearSaved label={label} testId={testId} cleared={cleared} disabled={disabled} onClear={onClear} /> : null;
  const standard = o.sensitive || o.default === undefined ? null : typeof o.default === "boolean" ? (o.default ? "On" : "Off") : escapeControlChars(lineOf(o.default));
  const help = [
    o.description && escapeControlChars(o.description, true),
    (o.type === "file" || o.type === "directory") && `The full path of a ${o.type === "file" ? "file" : "folder"}.`,
    standard !== null && `Without a value: ${standard}.`,
  ].filter(Boolean).join(" ");
  const field = { id: controlId, testId, label, error, locked: disabled, required: o.required, description: help };

  if (o.sensitive) {
    return (
      <div className="space-y-1">
        <ExtSecretField {...field} saved={o.configured && !cleared} value={typeof draft === "string" ? draft : ""} onChange={onChange} />
        {clearing}
      </div>
    );
  }
  const errorText = error ? <p role="alert" className="break-words text-2xs text-danger">{error}</p> : null;
  if (o.type === "boolean") {
    const value = draft ?? (cleared ? undefined : o.value);
    return (
      <Field controlId={controlId}>
        <Label id={`${controlId}-label`} className="block">{label}{o.required ? <span className="font-normal"> (required)</span> : null}</Label>
        <SegmentedControl
          aria-labelledby={`${controlId}-label`}
          testId={testId}
          size="sm"
          disabled={disabled}
          // Neither, while it has no value of its own.
          value={typeof value === "boolean" ? String(value) : null}
          onChange={(v) => onChange(v === "true")}
          items={[{ value: "true", label: "On", testId: `${testId}-on` }, { value: "false", label: "Off", testId: `${testId}-off` }]}
        />
        {help ? <FieldDescription className="break-words">{help}</FieldDescription> : null}
        {errorText}
        {clearing}
      </Field>
    );
  }
  const text = typeof draft === "string" ? draft : cleared ? "" : lineOf(o.value);
  if (o.choices) {
    return (
      <Field controlId={controlId}>
        <FieldLabel id={`${controlId}-label`} htmlFor={controlId} className="block">{label}{o.required ? <span className="font-normal"> (required)</span> : null}</FieldLabel>
        <Picker
          title={text ? escapeControlChars(text) : undefined}
          id={controlId}
          labelId={`${controlId}-label`}
          testId={testId}
          value={text === "" && draft === undefined ? null : text}
          onChange={onChange}
          placeholder="Not set"
          disabled={disabled}
          searchable={o.choices.length > 12}
          aria-describedby={help ? fieldDescriptionId(controlId) : undefined}
          aria-invalid={error ? true : undefined}
          tone={error ? "danger" : "default"}
          items={[...(o.required ? [] : [{ value: "", label: "Not set" }]), ...o.choices.filter((c) => c !== "").map((c) => ({ value: c, label: escapeControlChars(c) }))]}
        />
        {help ? <FieldDescription className="break-words">{help}</FieldDescription> : null}
        {errorText}
        {clearing}
      </Field>
    );
  }
  return (
    <div className="space-y-1">
      <ExtTextField {...field} mono={o.type === "file" || o.type === "directory"} value={text} onChange={onChange} />
      {clearing}
    </div>
  );
}

/** Portaled like the install confirmation. A click beside it does not throw away what was typed. */
export function PluginOptionsForm(props: PluginOptionsFormProps) {
  const titleId = useId();
  return createPortal(
    <Dialog open onClose={props.onClose} closeOnBackdrop={false} className="max-h-[85vh] overflow-y-auto" labelledBy={titleId}>
      <PluginOptionsBody {...props} titleId={titleId} />
    </Dialog>,
    document.body,
  );
}
