import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { AlertTriangle, Clock, ExternalLink, Info, MessageCircleQuestion, Plug } from "lucide-react";
import { api } from "@/lib/api";
import { isClaudeExtBusy, isClaudeExtDeclined, runClaudeExtAction, useClaudeExt, type ClaudeExtAction } from "@/lib/claude-ext-store";
import { CONVERSATION_COST_NOTE, RESTART_SESSION_NOTE, managerSigns } from "@/lib/claude-ext-view";
import { APPLY_KEY, RESTART_KEY, errorText, freeText, reportChange, toastFailure, useMountedRef, type ChangeSubject } from "@/components/claude-ext/common";
import { ExtTextField } from "@/components/claude-ext/fields";
import { strictNote } from "@/components/claude-ext/ServersTab";
import { copyText } from "@/components/handoff/HandoffArtifactChips";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { Field, FieldDescription, FieldLabel, fieldDescriptionId } from "@/components/ui/field";
import { Notice } from "@/components/ui/notice";
import { Select } from "@/components/ui/select";
import type { AskAnswerRequest, ExtChangeResult, ExtOk, ManagerSlashTarget, Overview, ParkedAsk, RestartReason, ServerStatusResponse } from "../../../shared/claude-ext.ts";
import { mcpFormOptions, type McpFormOption } from "../../../shared/mcp-form.ts";
import { escapeCapped, escapeControlChars } from "../../../shared/terminal-text.ts";
import { CLAUDE_LINK_LABEL_CONTINUE, CLAUDE_LINK_LABEL_DECLINE, webLinkAddress } from "../../../shared/tmux-choice-class.ts";

/*
 * What a Claude task's MCP servers need from the user, under the run's notes (docs/plans/claude-mcp-plugins-parity.md §3.12,
 * §7.5): project servers to decide on, servers that stopped working, requests no card shows, changes that wait, and a restart.
 * It is the present state, read from the store: what was solved is gone with the next overview.
 */

const quoted = (name: string): string => `“${escapeCapped(name, 80)}”`;

/** Names as one enumeration, the first few of them. */
function nameList(names: readonly string[]): string {
  const shown = names.slice(0, 5).map(quoted).join(", ");
  return names.length > 5 ? `${shown} and ${names.length - 5} more` : shown;
}

/** Why a restart is offered, in a line. The manager's Servers tab says the same at more length. */
const RESTART_WHY: Record<RestartReason, string> = {
  "stale-server": "A server that is not approved any more still runs in this session.",
  "load-approved": "A server you approved loads when the session is restarted.",
  "duplicate-found": "A plugin and a claude.ai connector offer the same server. After a restart the session uses the plugin’s.",
  "signed-in": "The account was signed in again after this session started. A restart takes the new sign-in.",
};

/** Whether there is anything to say. Servers that are just not connected (`quiet`) are a count on the button, never a notice. */
export function hasClaudeExtNotice(o: Overview | null): o is Overview {
  return o !== null && managerSigns(o).waiting > 0;
}

/* ── A link ─────────────────────────────────────────────────────────────── */

/**
 * "Open link" and "Copy link" for an address an MCP server asks to visit, with the host it opens beside them, out of the server's
 * own words above. Only a web address with no user name or password is opened or copied (`webLinkAddress`); for another one the
 * reason is shown instead. `children` (the answers to the server) are there in both cases.
 */
export function ClaudeLinkActions({ url, children }: { url: string; children?: ReactNode }) {
  const [notOpened, setNotOpened] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const link = webLinkAddress(url);
  const open = async (to: string) => {
    setNotOpened(null);
    try {
      if (!(await api.openExternal(to)).opened) setNotOpened("The browser did not open. Copy the link and open it yourself.");
    } catch (e) {
      setNotOpened(`The browser did not open (${errorText(e)}). Copy the link and open it yourself.`);
    }
  };
  const copy = async (to: string) => {
    if (await copyText(to)) setCopied(true);
  };
  return (
    <div className="space-y-1" data-testid="claude-link-actions">
      {notOpened ? <p role="alert" className="break-words text-2xs text-warning">{notOpened}</p> : null}
      {"refused" in link ? <p className="break-words text-2xs text-warning" data-testid="claude-link-refused">{link.refused}</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        {"url" in link ? (
          <>
            <Button type="button" size="sm" onClick={() => void open(link.url)} data-testid="claude-link-open">
              <ExternalLink aria-hidden className="mr-1 size-3.5" /> Open link
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => void copy(link.url)} data-testid="claude-link-copy">
              {copied ? "Copied" : "Copy link"}
            </Button>
            <span className="min-w-0 break-all text-2xs" data-testid="claude-link-host">
              Opens <span className="font-mono font-medium text-foreground">{link.host}</span>
            </span>
          </>
        ) : null}
        {children}
      </div>
    </div>
  );
}

/* ── A form ─────────────────────────────────────────────────────────────── */

export interface AskField {
  name: string;
  label: string;
  description?: string;
  required: boolean;
  /** `list` is a list of free text, typed with commas. */
  type: "text" | "number" | "integer" | "list" | "boolean" | "choice" | "choices";
  /** Of `boolean`, `choice` and `choices`: what is shown, and the value the server takes for it. */
  options: McpFormOption[];
  /** What the field starts with: text, or the positions of the chosen options. */
  initial: string | number[];
}

const rec = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** The fields of a server's form, read from its JSON schema the way a run's own form card reads it (`buildFormCard`). */
export function askFields(requestedSchema: unknown): AskField[] {
  const schema = rec(requestedSchema);
  const required = new Set(Array.isArray(schema?.required) ? schema.required.map(String) : []);
  return Object.entries(rec(schema?.properties) ?? {}).map(([name, raw]) => {
    const p = rec(raw) ?? {};
    const list = p.type === "array";
    const boolean = p.type === "boolean";
    const options = boolean ? [{ label: "Yes", value: true }, { label: "No", value: false }] : mcpFormOptions(p);
    const type = boolean ? "boolean" : options.length > 0 ? (list ? "choices" : "choice") : list ? "list" : p.type === "number" || p.type === "integer" ? p.type : "text";
    const at = (value: unknown): number => options.findIndex((o) => o.value === value);
    const given = p.default;
    const initial: AskField["initial"] =
      type === "choices"
        ? (Array.isArray(given) ? given.map(at).filter((i) => i >= 0) : [])
        : type === "choice" || type === "boolean"
          ? (at(given) >= 0 ? String(at(given)) : "")
          : given === undefined || given === null ? "" : Array.isArray(given) ? given.map(String).join(", ") : String(given);
    const description = str(p.description) ?? (type === "list" ? "Separate several with commas." : undefined);
    return { name, label: str(p.title) ?? name, ...(description ? { description } : {}), required: required.has(name), type, options, initial };
  });
}

export type AskValues = Record<string, string | number[]>;

/** A server names its fields, so one can be called like a part every object has (`constructor`). */
const own = <T,>(of: Record<string, T>, name: string): T | undefined => (Object.hasOwn(of, name) ? of[name] : undefined);

/** The answer's fields with their types, or what is wrong, by field. An optional field left empty is left out. */
export function askContent(fields: readonly AskField[], values: AskValues): { content: Record<string, unknown> } | { errors: Record<string, string> } {
  const content: [string, unknown][] = [];
  const errors: [string, string][] = [];
  for (const f of fields) {
    const v = own(values, f.name) ?? f.initial;
    const text = typeof v === "string" ? v.trim() : "";
    if (text === "" && (typeof v === "string" || v.length === 0)) {
      if (f.required) errors.push([f.name, "This is required."]);
    } else if (typeof v !== "string") {
      content.push([f.name, v.map((i) => f.options[i]!.value)]);
    } else if (f.type === "list") {
      content.push([f.name, text.split(",").map((s) => s.trim()).filter((s) => s !== "")]);
    } else if (f.type === "choice" || f.type === "boolean") {
      content.push([f.name, f.options[Number(text)]!.value]);
    } else if (f.type === "number" || f.type === "integer") {
      const n = Number(text);
      if (!Number.isFinite(n)) errors.push([f.name, "This is not a number."]);
      else if (f.type === "integer" && !Number.isInteger(n)) errors.push([f.name, "This is not a whole number."]);
      else content.push([f.name, n]);
    } else {
      content.push([f.name, text]);
    }
  }
  return errors.length > 0 ? { errors: Object.fromEntries(errors) } : { content: Object.fromEntries(content) };
}

function AskFieldControl({ field, value, error, locked, onChange }: {
  field: AskField;
  value: string | number[];
  error: string | undefined;
  locked: boolean;
  onChange: (value: string | number[]) => void;
}) {
  const id = useId();
  const label = freeText(field.label);
  const description = field.description ? freeText(field.description) : undefined;
  if (field.options.length === 0) {
    return <ExtTextField label={label} description={description} error={error} required={field.required} locked={locked} value={value as string} onChange={onChange} />;
  }
  const problem = error ? <p id={`${id}-error`} role="alert" className="text-2xs text-danger">{error}</p> : null;
  const describedBy = [description && fieldDescriptionId(id), error && `${id}-error`].filter(Boolean).join(" ") || undefined;
  if (typeof value !== "string") {
    return (
      <fieldset className="min-w-0 space-y-1" aria-describedby={describedBy} disabled={locked}>
        <legend className="break-words text-xs font-medium text-muted-foreground">{label}{field.required ? " (required)" : ""}</legend>
        {field.options.map((o, i) => (
          <label key={i} className="flex items-start gap-2 text-xs">
            <input
              type="checkbox"
              className="mt-0.5 accent-primary"
              checked={value.includes(i)}
              onChange={(e) => onChange(e.target.checked ? [...value, i].sort((a, b) => a - b) : value.filter((x) => x !== i))}
            />
            <span className="min-w-0 break-words">{freeText(o.label)}</span>
          </label>
        ))}
        {description ? <p id={fieldDescriptionId(id)} className="break-words text-2xs text-muted-foreground">{description}</p> : null}
        {problem}
      </fieldset>
    );
  }
  return (
    <Field controlId={id}>
      <FieldLabel htmlFor={id} className="min-w-0 break-words">{label}{field.required ? " (required)" : ""}</FieldLabel>
      <Select id={id} value={value} disabled={locked} aria-invalid={error ? true : undefined} aria-describedby={describedBy} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose…</option>
        {field.options.map((o, i) => <option key={i} value={String(i)}>{freeText(o.label)}</option>)}
      </Select>
      {description ? <FieldDescription className="break-words">{description}</FieldDescription> : null}
      {problem}
    </Field>
  );
}

/* ── One request of a server ────────────────────────────────────────────── */

export interface AskRowProps {
  ask: ParkedAsk;
  busy: boolean;
  /** Resolves to whether the answer was taken. */
  onAnswer: (ask: ParkedAsk, answer: AskAnswerRequest) => Promise<boolean>;
}

/** A request with its actions: a link to open, or a form to fill in. */
export function AskRow({ ask, busy, onAnswer }: AskRowProps) {
  const fields = ask.url === undefined ? askFields(ask.requestedSchema) : [];
  const [values, setValues] = useState<AskValues>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  // Its row stays until the overview is read again; it cannot be answered twice meanwhile.
  const [answered, setAnswered] = useState<AskAnswerRequest["action"] | null>(null);
  const mounted = useMountedRef();
  const waiting = busy || answered !== null;
  // From the press: `busy` is drawn only later, and a second press, or Enter in the form, can come before that.
  const sending = useRef(false);
  const answer = async (body: AskAnswerRequest) => {
    if (waiting || sending.current) return;
    sending.current = true;
    try {
      if ((await onAnswer(ask, body)) && mounted.current) setAnswered(body.action);
    } finally {
      sending.current = false;
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const made = askContent(fields, values);
    setErrors("errors" in made ? made.errors : {});
    if ("content" in made) void answer({ action: "accept", content: made.content });
  };
  const server = quoted(ask.server);
  const decline = (
    <Button type="button" size="sm" variant="outline" blocked={waiting} onClick={() => void answer({ action: "decline" })} data-testid="claude-ext-notice-ask-decline">
      {answered === "decline" ? "Declined" : CLAUDE_LINK_LABEL_DECLINE}
    </Button>
  );
  return (
    <Notice tone="warning" icon={<MessageCircleQuestion className="size-3.5" />} data-testid="claude-ext-notice-ask" data-kind={ask.url === undefined ? "form" : "link"}>
      <p className="break-words font-medium">{ask.url === undefined ? `The MCP server ${server} asks for input.` : `The MCP server ${server} asks you to open a link.`}</p>
      {ask.message ? <p className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words">{freeText(ask.message)}</p> : null}
      {ask.url === undefined ? (
        <form className="mt-1 space-y-2 rounded-md border border-border bg-background p-2" onSubmit={submit}>
          {fields.map((f) => (
            <AskFieldControl
              key={f.name}
              field={f}
              value={own(values, f.name) ?? f.initial}
              error={own(errors, f.name)}
              locked={waiting}
              onChange={(v) => setValues((cur) => ({ ...cur, [f.name]: v }))}
            />
          ))}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" blocked={waiting} data-testid="claude-ext-notice-ask-send">{busy ? "Sending…" : answered === "accept" ? "Sent" : "Send"}</Button>
            {decline}
          </div>
        </form>
      ) : (
        <>
          <code className="block max-h-20 select-all overflow-y-auto break-all rounded bg-muted/50 px-2 py-1 font-mono text-2xs" tabIndex={0} aria-label="Link">
            {escapeControlChars(ask.url)}
          </code>
          <ClaudeLinkActions url={ask.url}>
            <Button type="button" size="sm" variant="outline" blocked={waiting} onClick={() => void answer({ action: "accept" })} data-testid="claude-ext-notice-ask-accept">
              {answered === "accept" ? "Sent" : CLAUDE_LINK_LABEL_CONTINUE}
            </Button>
            {decline}
          </ClaudeLinkActions>
        </>
      )}
    </Notice>
  );
}

/* ── The notice ─────────────────────────────────────────────────────────── */

export interface ClaudeExtNoticeViewProps {
  overview: Overview;
  /** A turn runs or waits for an answer: what ends the session, or changes its tools, waits until it is over. */
  turnOpen: boolean;
  isBusy: (key: string) => boolean;
  /** Opens the manager's Servers tab, at a server's row when it is named. */
  onOpen: (name?: string) => void;
  onReconnect: (name: string) => void;
  onAnswer: AskRowProps["onAnswer"];
  onApply: (mode: "now" | "next-session") => void;
  onRestart: () => void;
}

/** Everything there is to say, with its actions. Render it only when `hasClaudeExtNotice`. */
export function ClaudeExtNoticeView({ overview: o, turnOpen, isBusy, onOpen, onReconnect, onAnswer, onApply, onRestart }: ClaudeExtNoticeViewProps) {
  const live = o.session === "live";
  const ending = isBusy(RESTART_KEY);
  const working = ending || isBusy(APPLY_KEY);
  const added = o.pending.filter((p) => p.state === "new").map((p) => p.name);
  const changed = o.pending.filter((p) => p.state === "changed").map((p) => p.name);
  const restart = live ? o.restart : null;
  const severe = o.strict !== null || o.violations.length > 0;
  return (
    <div className="max-h-[45vh] min-h-0 shrink space-y-1.5 overflow-y-auto border-b border-border/60 px-3 py-2" data-testid="claude-ext-notice">
      {severe || restart !== null ? (
        <Notice
          tone={severe ? "danger" : restart === "stale-server" ? "warning" : "info"}
          icon={severe ? <AlertTriangle className="size-3.5" /> : <Info className="size-3.5" />}
          data-testid="claude-ext-notice-restart"
          data-reason={o.strict ?? (o.violations.length > 0 ? "violation" : restart)}
        >
          {o.strict !== null ? <p className="break-words">{strictNote(o.strict, null, live)}</p> : null}
          {o.violations.length > 0 ? (
            <p className="break-words">
              Claude started {nameList(o.violations)} although Agetor held {o.violations.length === 1 ? "it" : "them"} back. Reject what you do not know{live ? ", then restart the session" : ""}.
            </p>
          ) : null}
          {restart !== null ? <p className="break-words">{RESTART_WHY[restart]}</p> : null}
          <div className="flex flex-wrap gap-2 pt-1">
            {o.violations.length > 0 ? (
              <Button type="button" size="sm" variant="outline" onClick={() => onOpen(o.violations[0])} data-testid="claude-ext-notice-violation-review">Review</Button>
            ) : null}
            {live ? (
              <Button type="button" size="sm" variant="outline" blocked={working || turnOpen} onClick={onRestart} data-testid="claude-ext-notice-restart-button">
                {ending ? "Restarting…" : "Restart session"}
              </Button>
            ) : null}
          </div>
          {live ? (
            <p>
              {RESTART_SESSION_NOTE}
              {turnOpen ? " Claude is working: you can restart when this turn ends." : ""}
            </p>
          ) : null}
        </Notice>
      ) : null}

      {o.pending.length > 0 ? (
        <Notice
          tone="warning"
          icon={<Plug className="size-3.5" />}
          data-testid="claude-ext-notice-pending"
          action={<Button type="button" size="sm" variant="outline" onClick={() => onOpen(o.pending[0]!.name)} data-testid="claude-ext-notice-review">Review</Button>}
        >
          {added.length > 0 ? (
            <p className="break-words">This repository adds {added.length === 1 ? "an MCP server that needs" : "MCP servers that need"} your approval: {nameList(added)}.</p>
          ) : null}
          {changed.length > 0 ? (
            <p className="break-words">{nameList(changed)} changed in the repository after you decided about {changed.length === 1 ? "it, and needs" : "them, and need"} your approval again.</p>
          ) : null}
        </Notice>
      ) : null}

      {o.attention.map(({ name, status }) => (
        <Notice key={name} tone="warning" icon={<AlertTriangle className="size-3.5" />} data-testid="claude-ext-notice-attention" data-name={name} data-status={status}>
          <p className="break-words">The MCP server {quoted(name)} {status === "needs-auth" ? "needs a sign-in" : "stopped working"}.</p>
          <div className="flex flex-wrap gap-2 pt-1">
            {status === "failed" && live ? (
              <Button type="button" size="sm" variant="outline" blocked={working || isBusy(`reconnect:${name}`)} aria-label={`Reconnect ${escapeControlChars(name)}`} onClick={() => onReconnect(name)} data-testid="claude-ext-notice-reconnect">
                {isBusy(`reconnect:${name}`) ? "Reconnecting…" : "Reconnect"}
              </Button>
            ) : null}
            <Button type="button" size="sm" variant="outline" aria-label={`${status === "needs-auth" ? "Sign in to" : "Details of"} ${escapeControlChars(name)}`} onClick={() => onOpen(name)} data-testid="claude-ext-notice-open">
              {status === "needs-auth" ? "Sign in" : "Details"}
            </Button>
          </div>
        </Notice>
      ))}

      {o.asks.map((ask) => <AskRow key={ask.id} ask={ask} busy={isBusy(`ask:${ask.id}`)} onAnswer={onAnswer} />)}

      {o.waitingChanges > 0 ? (
        <Notice tone="warning" icon={<Clock className="size-3.5" />} data-testid="claude-ext-notice-waiting">
          <p className="font-medium">{o.waitingChanges === 1 ? "One change of the extensions waits" : `${o.waitingChanges} changes of the extensions wait`} for this conversation.</p>
          <p>{CONVERSATION_COST_NOTE}</p>
          <div className="flex flex-wrap gap-2 pt-1">
            <Button type="button" size="sm" blocked={working || turnOpen} onClick={() => onApply("now")} data-testid="claude-ext-notice-apply-now">
              {isBusy(APPLY_KEY) ? "Applying…" : "Apply now"}
            </Button>
            <Button type="button" size="sm" variant="outline" blocked={working} onClick={() => onApply("next-session")} data-testid="claude-ext-notice-apply-next">
              From the next session
            </Button>
          </div>
          {turnOpen ? <p>Claude is working: you can apply now when this turn ends.</p> : null}
        </Notice>
      ) : null}
    </div>
  );
}

/** How a reconnect ended, said by a toast. */
function reportReconnect(name: string, r: ServerStatusResponse): void {
  if (r.status === "connected") toast.success(`${name} is connected`);
  else if (r.status === "pending") toast.info(`${name} is connecting`);
  else if (r.status === "needs-auth") toast.warning(`${name} needs a sign-in`);
  else if (r.status === null) toast.info(`${name} was reconnected`, { description: "Its state could not be read." });
  else toastFailure(`${name} did not connect`, new Error(r.error ?? "Claude Code gave no reason."));
}

/** The notice of one Claude task, under its run notes. Nothing when there is nothing to do. */
export function ClaudeExtNotice({ taskId, overview, turnOpen, onOpenManager }: {
  taskId: string;
  overview: Overview | null;
  turnOpen: boolean;
  /** Opens the manager for this task. The notice may be gone when it closes, so the panel decides where the focus returns to. */
  onOpenManager: (to: Partial<ManagerSlashTarget>) => void;
}) {
  const state = useClaudeExt();
  const confirm = useConfirm();
  if (!hasClaudeExtNotice(overview)) return null;
  const scope = { task: taskId };

  /**
   * Ends in `done`, or in a toast with the reason. Either is said also when the panel shows another task by then. `subject` names
   * what it changes, for when nobody knows whether it did.
   */
  async function act<T>(key: string, failure: string, subject: ChangeSubject, run: ClaudeExtAction<T>["run"], done?: (result: T) => void): Promise<boolean> {
    try {
      const result = await runClaudeExtAction<T>({ scope, key, run });
      done?.(result);
      return true;
    } catch (e) {
      // The user said no to what it would replace on the stack's other accounts: nothing failed.
      if (!isClaudeExtDeclined(e)) toastFailure(failure, e, undefined, subject);
      return false;
    }
  }

  const restart = async () => {
    if (!(await confirm({ title: "Restart this session?", description: RESTART_SESSION_NOTE, confirmLabel: "Restart session" }))) return;
    await act<ExtOk>(RESTART_KEY, "The session was not restarted", { what: "The session", done: "restarted" }, () => api.restartClaudeExtSession(taskId), () =>
      toast.success("The session has ended", { description: "Your next message continues the conversation in a new one." }));
  };

  return (
    <ClaudeExtNoticeView
      overview={overview}
      turnOpen={turnOpen}
      isBusy={(key) => isClaudeExtBusy(state, scope, key)}
      onOpen={(focus) => onOpenManager({ tab: "servers", ...(focus === undefined ? {} : { focus }) })}
      onReconnect={(name) =>
        void act<ServerStatusResponse>(`reconnect:${name}`, `${quoted(name)} was not reconnected`, { what: quoted(name), done: "reconnected" }, () => api.reconnectClaudeExtServer(scope, name), (r) => reportReconnect(quoted(name), r))}
      onAnswer={(ask, answer) =>
        act<ExtOk>(`ask:${ask.id}`, "The answer was not sent", { what: `The answer to ${quoted(ask.server)}`, done: "sent" }, () => api.answerClaudeExtAsk(taskId, ask.id, answer))}
      onApply={(mode) =>
        void act<ExtChangeResult>(APPLY_KEY, "The changes were not applied", { what: "The waiting changes", done: mode === "now" ? "applied in this session" : "left to the next session" }, () => api.applyClaudeExtChanges(taskId, mode), (r) =>
          mode === "now" ? reportChange("The changes are applied", r) : toast.success("The changes wait for the next session"))}
      onRestart={() => void restart()}
    />
  );
}
