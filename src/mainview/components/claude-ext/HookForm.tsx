/**
 * The form that adds or changes one hook. The fields everybody needs are fields; every other key of the hook stays in "More
 * options" as JSON, so saving never drops one this form does not know. What is sent is what is stored: a header or a key taken
 * out of "More options" is taken out of the file. Header values and secrets in an address arrive masked, and only a mask sent
 * back keeps what is stored (`mergeMaskedHook`). A stored secret that would go to another address is named first, and saving
 * that same hook again sends it.
 */
import { useState, type ReactNode } from "react";
import { EXT_MASK, keptHookSecretsForNewAddress, sameEndpoint, type ExtConfigScope, type HookEntry, type HookEventInfo, type HookRow } from "../../../shared/claude-ext.ts";
import { escapeControlChars } from "../../../shared/terminal-text.ts";
import { Field, FieldDescription, FieldLabel, fieldDescriptionId } from "@/components/ui/field";
import { Notice } from "@/components/ui/notice";
import { Picker, type PickerItem } from "@/components/ui/picker";
import { ExtCodeField, ExtTextField } from "./fields.tsx";
import { ExactText } from "./common.tsx";
import { FormShell } from "./RuleForm.tsx";
import { ScopePicker, scopeChoice, type ScopeNotes } from "./ScopePicker.tsx";

type MainField = "command" | "prompt" | "url" | "server" | "tool";

/** Claude's hook types, the fields each one needs, and what it does when it runs. */
const HOOK_TYPES: Record<string, { label: string; hint: string; main: readonly MainField[]; runs: string }> = {
  command: { label: "Command", hint: "Runs a shell command", main: ["command"], runs: "Claude runs this command on this computer, with your permissions and without asking" },
  prompt: { label: "Prompt", hint: "Asks a model once", main: ["prompt"], runs: "Claude sends this prompt to a model" },
  agent: { label: "Agent", hint: "Lets a model with tools check something", main: ["prompt"], runs: "Claude starts an agent with this prompt, which can use tools" },
  http: { label: "HTTP request", hint: "Sends the event to an address", main: ["url"], runs: "Claude sends what happened to this address" },
  mcp_tool: { label: "MCP tool", hint: "Calls a tool of an MCP server", main: ["server", "tool"], runs: "Claude calls this tool" },
};
const typeInfo = (type: string) => (Object.hasOwn(HOOK_TYPES, type) ? HOOK_TYPES[type]! : null);
const mainOf = (type: string): readonly MainField[] => typeInfo(type)?.main ?? [];

const MAIN_FIELD: Record<MainField, { label: string; placeholder: string; code: boolean }> = {
  command: { label: "Command", placeholder: "./scripts/check.sh", code: true },
  prompt: { label: "Prompt", placeholder: "Check that … $ARGUMENTS", code: true },
  url: { label: "Address", placeholder: "https://example.com/hook", code: false },
  server: { label: "Server", placeholder: "my-server", code: false },
  tool: { label: "Tool", placeholder: "my_tool", code: false },
};

export interface HookDraft extends Record<MainField, string> {
  event: string;
  matcher: string;
  type: string;
  /** Seconds. */
  timeout: string;
  /** Every other key, as a JSON object; empty for none. */
  more: string;
  scope: ExtConfigScope | null;
}
export type HookDraftErrors = Partial<Record<keyof HookDraft, string>>;

/** What the form starts with: empty, or the hook that is changed. */
export function hookDraftOf(row: HookRow | null): HookDraft {
  const draft: HookDraft = { event: "", matcher: "", type: "command", command: "", prompt: "", url: "", server: "", tool: "", timeout: "", more: "", scope: null };
  if (!row) return draft;
  const more: Record<string, unknown> = {};
  const main: readonly string[] = mainOf(row.type);
  for (const [key, value] of Object.entries(row.config)) {
    if (key === "type") continue;
    if (main.includes(key) && typeof value === "string") draft[key as MainField] = value;
    else if (key === "timeout" && typeof value === "number") draft.timeout = String(value);
    else more[key] = value;
  }
  return { ...draft, event: row.event, matcher: row.matcher, type: row.type, more: Object.keys(more).length > 0 ? JSON.stringify(more, null, 2) : "" };
}

/** An event the catalog does not have (this `claude` does not know it) may have a matcher, as far as anybody can tell. */
export const supportsMatcher = (event: string, events: readonly HookEventInfo[]): boolean =>
  event !== "" && (events.find((e) => e.name === event)?.supportsMatcher ?? true);

function parseMore(text: string): Record<string, unknown> | null {
  if (text.trim() === "") return {};
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The hook to store, or what is missing. `original` is the row that is changed, null for a new hook. */
export function hookEntryOf(draft: HookDraft, original: HookRow | null, events: readonly HookEventInfo[]): { entry: HookEntry } | { errors: HookDraftErrors } {
  const errors: HookDraftErrors = {};
  if (draft.event === "") errors.event = "Choose an event.";

  const main = mainOf(draft.type);
  for (const field of main) if (draft[field].trim() === "") errors[field] = "This is needed.";

  const timeout = draft.timeout.trim() === "" ? null : Number(draft.timeout);
  if (timeout !== null && !(Number.isFinite(timeout) && timeout > 0)) errors.timeout = "Write a number of seconds above 0, or leave it empty.";

  const more = parseMore(draft.more);
  const own = ["type", ...main, ...(draft.timeout.trim() === "" ? [] : ["timeout"])];
  const twice = more && own.find((key) => Object.hasOwn(more, key));
  if (!more) errors.more = "This is not a JSON object. Write it like {\"async\": true}.";
  else if (twice) errors.more = `“${twice}” has its own field above. Take it out here.`;

  if (Object.keys(errors).length > 0) return { errors };

  const set: Record<string, unknown> = { type: draft.type };
  for (const field of main) set[field] = draft[field];
  if (timeout !== null) set.timeout = timeout;
  Object.assign(set, more);
  // The keys that were there keep their order, so the file changes only where the hook did.
  const keys = [...Object.keys(original?.config ?? {}).filter((k) => Object.hasOwn(set, k)), ...Object.keys(set)];
  const config = Object.fromEntries([...new Set(keys)].map((k) => [k, set[k]]));

  // A matcher the form does not show is left as it is, unless the hook moves to an event that has none.
  const kept = original !== null && draft.event === original.event && (draft.matcher === original.matcher || !supportsMatcher(draft.event, events));
  const matcher = kept ? original.matcher : supportsMatcher(draft.event, events) ? draft.matcher.trim() : "";
  return { entry: { event: draft.event, matcher, config } };
}

/** "A", "A and B", "A, B and C". */
const enumerate = (items: readonly string[]): string =>
  items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]!}`;

/**
 * Which stored secrets a changed hook keeps while it goes elsewhere, in a sentence: "The stored Authorization header will be
 * sent to other.example." Null when none does (`keptHookSecretsForNewAddress`, which `mergeMaskedHook` keeps exactly).
 */
export function movedHookSecrets(original: HookRow, next: HookEntry): string | null {
  const kept = keptHookSecretsForNewAddress(original.config, next.config);
  if (kept.length === 0) return null;
  const what = `The stored ${escapeControlChars(enumerate(kept))}`;
  if (sameEndpoint(original.config, next.config)) return `${what} will be kept while this hook’s settings name a new address.`;
  const { type, url } = next.config;
  if (type === "http" && typeof url === "string") {
    const host = URL.canParse(url) ? new URL(url).host : "";
    return `${what} will be sent to ${host === "" ? "the new address" : escapeControlChars(host)}.`;
  }
  return `${what} will stay in this hook, which no longer sends to the address it was saved for.`;
}

/** Under a backup account's own entry: a change is made there, and nowhere else. */
const OWN_ENTRY_NOTE = "This is in this account’s own settings file: a change here is made on this account only.";

const eventItems = (events: readonly HookEventInfo[], current: string): PickerItem[] => [
  ...(current !== "" && !events.some((e) => e.name === current) ? [{ value: current, label: escapeControlChars(current), hint: "This Claude Code does not list it." }] : []),
  ...events.map((e) => ({ value: e.name, label: e.name, ...(e.summary ? { hint: e.summary } : {}) })),
];

const typeItems = (current: string): PickerItem[] => [
  ...Object.entries(HOOK_TYPES).map(([value, t]) => ({ value, label: t.label, hint: t.hint })),
  ...(typeInfo(current) ? [] : [{ value: current, label: escapeControlChars(current), hint: "Agetor does not know this type: change it under More options." }]),
];

export interface HookFormViewProps {
  /** The hook that is changed; null: a new one. */
  original: HookRow | null;
  draft: HookDraft;
  /** Shown once the user tried to save. */
  errors: HookDraftErrors;
  /** The catalog (`HooksResponse.events`). */
  events: readonly HookEventInfo[];
  allowed: readonly ExtConfigScope[];
  /** What each scope means here (`settingsScopeNotes`); `user` also for a changed hook of "All my projects". */
  scopeNotes?: ScopeNotes;
  /** Stored secrets the hook as it is now would send elsewhere (`movedHookSecrets`): saving it again sends them. */
  moved?: string | null;
  busy: boolean;
  error?: ReactNode;
  onChange(patch: Partial<HookDraft>): void;
  onSubmit(): void;
  onCancel(): void;
}

const ID = "claude-ext-hooks-form";

export function HookFormView({ original, draft, errors, events, allowed, scopeNotes = {}, moved, busy, error, onChange, onSubmit, onCancel }: HookFormViewProps) {
  const summary = events.find((e) => e.name === draft.event)?.summary;
  const main = mainOf(draft.type);
  // The form opens above the list, which can be far from the row's Edit button: the focus brings it into view. Not again when
  // the user picks another type.
  const focusMain = original !== null && draft.type === original.type;
  const masked = draft.url.includes(EXT_MASK) || draft.more.includes(EXT_MASK);
  // The file shown is the one written; this says which accounts get the change.
  const accountNote = original?.source === "own" ? OWN_ENTRY_NOTE : original?.source === "user" ? scopeNotes.user : undefined;
  return (
    <FormShell testId={ID} title={original ? "Edit hook" : "Add a hook"} submitLabel={original ? "Save hook" : "Add hook"} busy={busy} error={error} onSubmit={onSubmit} onCancel={onCancel}>
      <PickerField
        name="event"
        label="When it runs"
        value={draft.event || null}
        items={eventItems(events, draft.event)}
        searchable
        placeholder="Choose an event"
        description={summary || "The moment in a session that starts this hook."}
        error={errors.event}
        disabled={busy}
        onChange={(event) => onChange({ event })}
      />
      {supportsMatcher(draft.event, events) && (
        <ExtTextField
          label="Matcher"
          mono
          value={draft.matcher}
          locked={busy}
          onChange={(matcher) => onChange({ matcher })}
          placeholder="Bash|Edit"
          description="Only for what matches, such as a tool’s name. Leave it empty for every time."
          testId="claude-ext-hooks-form-matcher"
        />
      )}
      <PickerField
        name="type"
        label="What it does"
        value={draft.type}
        items={typeItems(draft.type)}
        disabled={busy}
        onChange={(type) => onChange({ type })}
      />
      {main.map((field, i) => {
        const { label, placeholder, code } = MAIN_FIELD[field];
        const props = {
          label,
          placeholder,
          required: true,
          value: draft[field],
          locked: busy,
          autoFocus: focusMain && i === 0,
          error: errors[field] ?? null,
          onChange: (text: string) => onChange({ [field]: text }),
          testId: `claude-ext-hooks-form-${field}`,
        };
        return code ? <ExtCodeField key={field} {...props} rows={3} /> : <ExtTextField key={field} {...props} mono />;
      })}
      <ExtTextField
        // Not a number input: that one reports what is no number as empty, and the limit would be dropped without a word.
        label="Time limit in seconds"
        value={draft.timeout}
        locked={busy}
        onChange={(timeout) => onChange({ timeout })}
        description="Leave it empty for Claude’s own limit."
        error={errors.timeout ?? null}
        testId="claude-ext-hooks-form-timeout"
      />
      <ExtCodeField
        label="More options (JSON)"
        rows={draft.more ? 4 : 2}
        autoFocus={focusMain && main.length === 0}
        value={draft.more}
        locked={busy}
        onChange={(more) => onChange({ more })}
        placeholder={draft.type === "http" ? '{"headers": {"X-Example": "value"}}' : '{"statusMessage": "Checking…"}'}
        description={
          masked
            ? `Every other setting of the hook. ${EXT_MASK} stands for a saved value that is not shown: leave it to keep the value. What you take out is taken out of the file.`
            : "Every other setting of the hook. Usually empty."
        }
        error={errors.more ?? null}
        testId="claude-ext-hooks-form-more"
      />
      {original ? (
        <div className="space-y-0.5 text-2xs text-muted-foreground">
          <p className="break-all" data-testid="claude-ext-hooks-form-source">
            Saved where it is: {escapeControlChars(original.sourceLabel)}
            {original.path ? ` · ${escapeControlChars(original.path)}` : ""}
          </p>
          {accountNote && (
            <p className="break-words" data-testid="claude-ext-hooks-form-account">
              {accountNote}
            </p>
          )}
        </div>
      ) : (
        <ScopePicker value={draft.scope} allowed={allowed} notes={scopeNotes} disabled={busy} onChange={(scope) => onChange({ scope })} testId="claude-ext-hooks-form-scope" />
      )}
      {moved && (
        <Notice tone="warning" role="alert" data-testid="claude-ext-hooks-form-moved">
          <p className="break-words">{moved}</p>
          <p className="break-words">Save again to keep it, or take it out under More options.</p>
        </Notice>
      )}
    </FormShell>
  );
}

function PickerField({ name, label, description, error, ...picker }: {
  name: string;
  label: string;
  value: string | null;
  items: PickerItem[];
  searchable?: boolean;
  placeholder?: string;
  description?: string;
  error?: string;
  disabled: boolean;
  onChange(value: string): void;
}) {
  const id = `${ID}-${name}-control`;
  return (
    <Field controlId={id} className="min-w-0">
      <FieldLabel id={`${id}-label`} className="block">{label}</FieldLabel>
      <Picker
        {...picker}
        id={id}
        labelId={`${id}-label`}
        testId={`${ID}-${name}`}
        aria-invalid={error ? true : undefined}
        aria-describedby={[description && fieldDescriptionId(id), error && `${id}-error`].filter(Boolean).join(" ") || undefined}
      />
      {description && <FieldDescription className="break-words">{description}</FieldDescription>}
      {error && (
        <p id={`${id}-error`} role="alert" className="text-2xs text-danger" data-testid={`${ID}-${name}-error`}>
          {error}
        </p>
      )}
    </Field>
  );
}

export interface HookFormProps extends Omit<HookFormViewProps, "draft" | "errors" | "onChange" | "onSubmit"> {
  /** `scope` is what the user picked, for a new hook; a changed one stays in its file. */
  onSubmit(entry: HookEntry, scope: ExtConfigScope): void;
}

/** Mount it under a `key` per hook: what it starts with is read once. */
export function HookForm({ onSubmit, ...rest }: HookFormProps) {
  const { original, events, allowed } = rest;
  const [draft, setDraft] = useState(() => hookDraftOf(original));
  const [tried, setTried] = useState(false);
  /** Stored secrets this hook would send elsewhere, said once; saving the same hook again sends it. */
  const [moving, setMoving] = useState<{ sent: string; note: string } | null>(null);
  const result = hookEntryOf(draft, original, events);
  return (
    <HookFormView
      {...rest}
      draft={draft}
      moved={moving?.note ?? null}
      errors={tried && "errors" in result ? result.errors : {}}
      onChange={(patch) => {
        setMoving(null);
        setDraft((d) => ({ ...d, ...patch }));
      }}
      onSubmit={() => {
        setTried(true);
        if (!("entry" in result)) return;
        const note = original ? movedHookSecrets(original, result.entry) : null;
        const sent = JSON.stringify(result.entry);
        if (note !== null && moving?.sent !== sent) {
          setMoving({ sent, note });
          return;
        }
        onSubmit(result.entry, scopeChoice(draft.scope, allowed));
      }}
    />
  );
}

/* ── The confirmation ───────────────────────────────────────────────────── */

/** What a hook will do, whole: the text it runs, and every other setting as it is stored; and a stored secret it sends elsewhere. */
export function HookConfirmBody({ entry, path, moved }: { entry: HookEntry; path: string | null; moved?: string | null }) {
  const { event, matcher, config } = entry;
  const type = typeof config.type === "string" ? config.type : "";
  const main = mainOf(type);
  const rest = Object.fromEntries(Object.entries(config).filter(([k]) => k !== "type" && !main.includes(k as MainField)));
  // One box each: a command cannot write what looks like the next part.
  const parts = [
    ...(matcher ? [{ label: "Only for what matches", text: matcher }] : []),
    ...main.map((k) => ({ label: MAIN_FIELD[k].label, text: String(config[k]) })),
    ...(Object.keys(rest).length > 0 ? [{ label: "Other settings", text: JSON.stringify(rest, null, 2) }] : []),
  ];
  return (
    <div className="space-y-2">
      <p className="break-words">
        {typeInfo(type)?.runs ?? `Claude runs this hook (${escapeControlChars(type)})`}, at every <strong>{escapeControlChars(event)}</strong>{matcher ? ", for what the matcher below names" : ""}.
      </p>
      <div className="space-y-2" data-testid="claude-ext-hooks-confirm-code">
        {parts.map(({ label, text }) => (
          <div key={label} className="space-y-1">
            <p className="text-2xs font-medium">{label}</p>
            <ExactText text={text} label={label} strict className="text-foreground" />
          </div>
        ))}
      </div>
      {path && <p className="break-all">It is kept in {escapeControlChars(path)}.</p>}
      {moved && (
        <p className="break-words font-medium text-warning" data-testid="claude-ext-hooks-confirm-moved">
          {moved}
        </p>
      )}
    </div>
  );
}
