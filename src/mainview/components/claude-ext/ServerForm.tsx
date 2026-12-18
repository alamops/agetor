import { useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Field, Label } from "@/components/ui/field";
import { Notice } from "@/components/ui/notice";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { ClaudeExtApiError, api } from "@/lib/api";
import { isClaudeExtBusy, isClaudeExtDeclined, runClaudeExtAction, useClaudeExt, type ClaudeExtAction } from "@/lib/claude-ext-store";
import { allowedScopes } from "@/lib/claude-ext-view";
import {
  canonicalMcpDefinition,
  keptSecretsForNewAddress,
  launchedProgram,
  sameEndpoint,
  mcpDefinitionNote,
  redactUrl,
  type ExtChangeResult,
  type ExtConfigScope,
  type ExtContext,
  type ExtScope,
  type McpRemoteDefinition,
  type McpServerDefinition,
  type RedactedMcpConfig,
  type ServerAddResponse,
} from "../../../shared/claude-ext.ts";
import { isValidMcpServerName, parseMcpJsonPaste } from "../../../shared/claude-ext-parse.ts";
import { escapeControlChars } from "../../../shared/terminal-text.ts";
import { webLinkAddress } from "../../../shared/tmux-choice-class.ts";
import {
  BUSY_BUTTON_CLASS,
  changeToast,
  errorText,
  ExactText,
  failureTitle,
  readErrorText,
  subjectText,
  toastFailure,
  useMountedRef,
  type ChangeLeft,
  type ChangeSubject,
} from "./common.tsx";
import { ExtCodeField, ExtSecretField, ExtTextField } from "./fields.tsx";
import { ScopePicker, scopeChoice } from "./ScopePicker.tsx";

/* ── Shared by the forms of the Servers tab ─────────────────────────────── */

/**
 * Why a request failed, in the core's words, with the page it offers instead. `read`: it was no change, so `title` always holds.
 * `subject` names what was changed, for when nobody knows whether it was.
 */
export function RequestError({ title, error, read, subject, testId }: { title: string; error: unknown; read?: boolean; subject?: ChangeSubject; testId?: string }) {
  const given = error instanceof ClaudeExtApiError ? error.extra("ext-claude-failed")?.link : undefined;
  // Claude's words name the page: where it goes is said beside the button, and an address that hides it is not opened.
  const link = given === undefined ? null : webLinkAddress(given);
  const open = async (url: string) => {
    try {
      if ((await api.openExternal(url)).opened) return;
      toast.error("The browser did not open", { description: url, duration: Infinity });
    } catch (e) {
      toast.error("The browser did not open", { description: `${errorText(e)} ${url}`, duration: Infinity });
    }
  };
  return (
    <Notice tone="danger" data-testid={testId}>
      <p className="break-words font-medium">{read ? title : failureTitle(title, error, subject)}</p>
      <p className="whitespace-pre-line break-words">{read ? readErrorText(error) : errorText(error)}</p>
      {link && "url" in link ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => void open(link.url)} data-testid="claude-ext-servers-open-link">
            Add it on claude.ai
          </Button>
          <span className="min-w-0 break-all text-2xs" data-testid="claude-ext-servers-open-link-host">
            Opens <span className="font-mono font-medium text-foreground">{link.host}</span>
          </span>
        </div>
      ) : link ? (
        <p className="break-words text-2xs text-warning" data-testid="claude-ext-servers-open-link-refused">{link.refused}</p>
      ) : null}
    </Notice>
  );
}

/**
 * Says a change was made, what running sessions still have to do with it, and what is left for the user to know. A note, or a
 * copy that did not reach every account of the stack, is a warning that stays until it was read.
 */
export function reportChange(title: string, result: ChangeLeft): void {
  const { kind, description, ...rest } = changeToast(result);
  toast[kind](title, { ...rest, ...(description === undefined ? {} : { description: <span className="whitespace-pre-line break-words">{description}</span> }) });
}

/**
 * One request of a form: its busy state, and the error it ended with. Both the result and the error reach the user when the form
 * is gone by then: `done` gets `mounted: false`, and the error becomes a toast. `subject` names what the request changes, for
 * when nobody knows whether it did: the one of the request that failed is kept with its error, as `subject`.
 */
export function useFormRequest(scope: ExtScope, key: string, failure: string, subject?: ChangeSubject) {
  const [failed, setFailed] = useState<{ error: unknown; subject: ChangeSubject | undefined } | null>(null);
  const mounted = useMountedRef();
  const busy = isClaudeExtBusy(useClaudeExt(), scope, key);
  async function send<T>(run: ClaudeExtAction<T>["run"], done: (result: T, mounted: boolean) => void): Promise<void> {
    if (busy) return;
    setFailed(null);
    // What was sent, also when the form is edited before the answer comes.
    const sent = subject;
    try {
      done(await runClaudeExtAction<T>({ scope, key, run }), mounted.current);
    } catch (e) {
      // The user said no to what it would replace on the stack's other accounts: the form stays as it was, with nothing to fix.
      if (isClaudeExtDeclined(e)) return;
      if (mounted.current) setFailed({ error: e, subject: sent });
      else toastFailure(failure, e, undefined, sent);
    }
  }
  return { busy, error: failed?.error ?? null, subject: failed?.subject, send };
}

/** The last row of a form. */
export function FormButtons({ label, busyLabel, busy, onCancel, testId }: {
  label: string;
  busyLabel: string;
  busy: boolean;
  onCancel: () => void;
  testId: string;
}) {
  return (
    <div className="flex flex-wrap justify-end gap-2">
      <Button type="button" variant="ghost" size="sm" onClick={onCancel} data-testid={`${testId}-cancel`}>
        {busy ? "Close" : "Cancel"}
      </Button>
      {/* `useFormRequest` sends nothing while it is busy. */}
      <Button type="submit" size="sm" className={BUSY_BUTTON_CLASS} aria-disabled={busy || undefined} aria-busy={busy || undefined} data-testid={`${testId}-submit`}>
        {busy ? busyLabel : label}
      </Button>
    </div>
  );
}

const NAME_HELP = "Letters, digits, hyphens and underscores.";
export const nameError = (name: string): string | null =>
  name === "" ? "Give the server a name."
  : isValidMcpServerName(name) ? null
  : "Use only letters, digits, hyphens and underscores, and do not start with a hyphen.";

/* ── A definition as form fields ────────────────────────────────────────── */

type Transport = "stdio" | McpRemoteDefinition["type"];
const TRANSPORT_LABEL: Record<Transport, string> = {
  stdio: "Program",
  http: "HTTP",
  sse: "SSE",
  "streamable-http": "Streamable HTTP",
  ws: "WebSocket",
};

export interface ServerFields {
  transport: Transport;
  command: string;
  /** One per line. */
  args: string;
  /** `NAME=value` per line. */
  env: string;
  url: string;
  /** `Name: value` per line. */
  headers: string;
  clientId: string;
  callbackPort: string;
}
export type ServerFieldErrors = Partial<Record<keyof ServerFields, string>>;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v) : "");
const pairs = (v: unknown, between: string): string => (isObject(v) ? Object.entries(v).map(([k, x]) => `${k}${between}${text(x)}`).join("\n") : "");

const transportOf = (config: RedactedMcpConfig): Transport => {
  const { type } = config;
  if (typeof type === "string" && Object.hasOwn(TRANSPORT_LABEL, type)) return type as Transport;
  return config.url !== undefined && config.command === undefined ? "http" : "stdio";
};

export function fieldsOf(config: RedactedMcpConfig): ServerFields {
  const oauth = isObject(config.oauth) ? config.oauth : {};
  return {
    transport: transportOf(config),
    command: text(config.command),
    args: Array.isArray(config.args) ? config.args.map(text).join("\n") : "",
    env: pairs(config.env, "="),
    url: text(config.url),
    headers: pairs(config.headers, ": "),
    clientId: text(oauth.clientId),
    callbackPort: text(oauth.callbackPort),
  };
}

/** `NAME=value` or `Name: value` lines. The message names the line, never its value. */
function readPairs(value: string, form: RegExp, example: string): { ok: true; map: Record<string, string> } | { ok: false; error: string } {
  const entries: [string, string][] = [];
  for (const [i, line] of value.split(/\r?\n/).entries()) {
    if (line.trim() === "") continue;
    const m = form.exec(line);
    if (!m) return { ok: false, error: `Line ${i + 1} is not “${example}”.` };
    const name = m[1]!.trim();
    if (entries.some(([n]) => n === name)) return { ok: false, error: `“${name}” is there twice.` };
    entries.push([name, m[2]!]);
  }
  return { ok: true, map: Object.fromEntries(entries) };
}

/**
 * The definition the fields describe. `stored` is the redacted one an edit began from: keys the form does not show come from it,
 * and a mask the user left alone is sent back, which keeps its stored value. A list that was emptied is sent empty, because one
 * that is left out would be kept.
 */
export function buildDefinition(
  stored: RedactedMcpConfig | null,
  f: ServerFields,
): { ok: true; definition: McpServerDefinition } | { ok: false; errors: ServerFieldErrors } {
  const errors: ServerFieldErrors = {};
  const remote = f.transport !== "stdio";
  // Another kind of server has nothing of the old one.
  const from = stored !== null && (transportOf(stored) !== "stdio") === remote ? stored : {};

  if (!remote) {
    const env = readPairs(f.env, /^([^=]+)=([\s\S]*)$/, "NAME=value");
    if (!env.ok) errors.env = env.error;
    if (f.command.trim() === "") errors.command = "Type the command that starts the server.";
    if (!env.ok || errors.command) return { ok: false, errors };
    const args = f.args.split(/\r?\n/).filter((l) => l !== "");
    const { args: hadArgs, env: hadEnv, ...rest } = from;
    return {
      ok: true,
      definition: {
        ...rest,
        type: "stdio",
        command: f.command.trim(),
        ...(args.length > 0 || hadArgs !== undefined ? { args } : {}),
        ...(Object.keys(env.map).length > 0 || hadEnv !== undefined ? { env: env.map } : {}),
      },
    };
  }

  const url = f.url.trim();
  const scheme = f.transport === "ws" ? /^wss?:\/\/[^\s/]/i : /^https?:\/\/[^\s/]/i;
  if (url === "") errors.url = "Type the server’s address.";
  else if (!scheme.test(url) && !url.includes("${")) errors.url = `Start the address with ${f.transport === "ws" ? "ws:// or wss://" : "http:// or https://"}.`;
  const headers = readPairs(f.headers, /^([^:\s]+)\s*:(?!\/\/)\s*([\s\S]*)$/, "Name: value");
  if (!headers.ok) errors.headers = headers.error;
  const port = f.callbackPort.trim();
  if (port !== "" && !(/^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) errors.callbackPort = "Use a whole number from 1 to 65535.";
  if (!headers.ok || Object.keys(errors).length > 0) return { ok: false, errors };

  const { headers: hadHeaders, oauth: hadOauth, ...rest } = from;
  const { clientId: _id, callbackPort: _port, ...oauthRest } = isObject(hadOauth) ? hadOauth : {};
  const clientId = f.clientId.trim();
  const oauth = { ...oauthRest, ...(clientId === "" ? {} : { clientId }), ...(port === "" ? {} : { callbackPort: Number(port) }) };
  return {
    ok: true,
    definition: {
      ...rest,
      type: f.transport as McpRemoteDefinition["type"],
      url,
      ...(Object.keys(headers.map).length > 0 || hadHeaders !== undefined ? { headers: headers.map } : {}),
      ...(Object.keys(oauth).length > 0 || hadOauth !== undefined ? { oauth } : {}),
    },
  };
}

/** False for a definition the fields would change by only showing it (an argument with a line break, an empty one): that one is edited as JSON. */
export function fitsFields(config: RedactedMcpConfig): boolean {
  const built = buildDefinition(config, fieldsOf(config));
  return built.ok && canonicalMcpDefinition(built.definition) === canonicalMcpDefinition({ ...config, type: transportOf(config) });
}

/** "A", "A and B", "A, B and C". */
const enumerate = (items: readonly string[]): string =>
  items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]!}`;

/**
 * Which stored secrets an edit sends somewhere new, in a sentence: "The stored Authorization header will be sent to
 * other.example." `kept` is `keptSecretsForNewAddress`; each item fits after "The stored".
 */
export function movedSecretsNote(kept: readonly string[], definition: McpServerDefinition, stored?: unknown): string {
  const what = `The stored ${escapeControlChars(enumerate(kept))}`;
  if (stored !== undefined && sameEndpoint(stored, definition)) return `${what} will be kept while this server’s settings name a new address.`;
  const { url, command } = definition as { url?: unknown; command?: unknown };
  // The same command: its name alone is the one that did not change. A launcher (`npx`, `uvx`, `docker`, …) may start another
  // program; of any other command, and of a launcher that runs the same one, only the arguments are known to have changed.
  const sameCommand = typeof stored === "object" && stored !== null && (stored as { command?: unknown }).command === command;
  if (typeof url !== "string" && sameCommand) {
    const runs = launchedProgram(definition);
    const now = runs !== null && runs !== launchedProgram(stored) ? "now starts another program" : "is now started with other arguments";
    return `${what} will be passed to “${escapeControlChars(String(command))}”, which ${now}.`;
  }
  if (typeof url !== "string") return `${what} will be passed to the program “${escapeControlChars(String(command))}”.`;
  const host = URL.canParse(url) ? new URL(url).host : "";
  return `${what} will be sent to ${escapeControlChars(host !== "" ? host : redactUrl(url))}.`;
}

const EMPTY: ServerFields = { transport: "stdio", command: "", args: "", env: "", url: "", headers: "", clientId: "", callbackPort: "" };

/* ── The form ───────────────────────────────────────────────────────────── */

export interface ServerFormProps {
  scope: ExtScope;
  /** Null until the list was read. */
  context: ExtContext | null;
  /**
   * The stored server to edit; a new one is added without it. Read once, so a poll never replaces what is being typed. `own`: the
   * entry a backup account of a stack has of its own, which is edited there.
   */
  edit?: { name: string; scope: ExtConfigScope; scopeLabel: string; config: RedactedMcpConfig; own?: true };
  /** Saved, cancelled or closed. */
  onClose: () => void;
}

/** Adds a server from its fields, or edits a stored one. */
export function ServerForm({ scope, context, edit: editNow, onClose }: ServerFormProps) {
  const [edit] = useState(editNow);
  const [name, setName] = useState("");
  const [fields, setFields] = useState<ServerFields>(() => (edit ? fieldsOf(edit.config) : EMPTY));
  // Null: edited in fields.
  const [json, setJson] = useState<string | null>(() => (edit && !fitsFields(edit.config) ? JSON.stringify(edit.config, null, 2) : null));
  const [clientSecret, setClientSecret] = useState("");
  const [picked, setPicked] = useState<ExtConfigScope | null>(null);
  const [moreOpen, setMoreOpen] = useState(fields.clientId !== "" || fields.callbackPort !== "");
  const [errors, setErrors] = useState<ServerFieldErrors & { name?: string; json?: string }>({});
  /** Stored secrets the definition would send to a new address, said once; saving that same definition again sends it. */
  const [moving, setMoving] = useState<{ sent: string; note: string; many: boolean } | null>(null);
  const failure = edit ? `“${escapeControlChars(edit.name)}” was not saved` : "The server was not added";
  const subject: ChangeSubject = edit
    ? { what: `“${subjectText(edit.name)}”`, done: "saved" }
    : { what: name.trim() === "" ? "The server" : `The server “${subjectText(name.trim())}”`, done: "added" };
  const request = useFormRequest(scope, edit ? `edit:${edit.scope}:${edit.name}` : "add", failure, subject);
  const testId = edit ? "claude-ext-servers-edit" : "claude-ext-servers-add";
  const allowed = allowedScopes(context);
  const remote = fields.transport !== "stdio";

  const put = (patch: Partial<ServerFields>) => {
    setMoving(null);
    setFields((f) => ({ ...f, ...patch }));
    setErrors((e) => Object.fromEntries(Object.entries(e).filter(([k]) => !(k in patch))));
  };

  function read(): McpServerDefinition | null {
    const found: typeof errors = {};
    const wrongName = edit ? null : nameError(name.trim());
    if (wrongName) found.name = wrongName;
    let definition: McpServerDefinition | null = null;
    if (json !== null) {
      const parsed = parseMcpJsonPaste(json);
      if (!parsed.ok) found.json = parsed.error;
      else if (parsed.servers.length !== 1 || parsed.servers[0]!.name !== null) found.json = "Keep only this server’s own definition, without its name.";
      else definition = parsed.servers[0]!.definition;
    } else {
      const built = buildDefinition(edit?.config ?? null, fields);
      if (built.ok) definition = built.definition;
      else Object.assign(found, built.errors);
    }
    setErrors(found);
    if (found.callbackPort) setMoreOpen(true);
    return Object.keys(found).length === 0 ? definition : null;
  }

  function submit(e: FormEvent): void {
    e.preventDefault();
    const definition = read();
    if (!definition) return;
    const secret = json === null && remote && clientSecret !== "" ? { clientSecret } : {};
    const done = (title: string) => (result: ExtChangeResult, mounted: boolean) => {
      reportChange(title, result);
      if (mounted) onClose();
    };
    if (edit) {
      const kept = keptSecretsForNewAddress(edit.config, definition);
      const sent = canonicalMcpDefinition(definition);
      if (kept.length > 0 && moving?.sent !== sent) {
        setMoving({ sent, note: movedSecretsNote(kept, definition, edit.config), many: kept.length > 1 });
        return;
      }
      void request.send<ExtChangeResult>(
        () => api.editClaudeExtServer(scope, edit.name, { definition, scope: edit.scope, ...secret, ...(edit.own ? { own: true } : {}) }),
        done(`“${edit.name}” is saved`),
      );
    } else {
      const to = name.trim();
      void request.send<ServerAddResponse>(
        () => api.addClaudeExtServer(scope, { definition, name: to, scope: scopeChoice(picked, allowed), ...secret }),
        done(`“${to}” is added`),
      );
    }
  }

  // Stays in the definition and has no field, so it is shown.
  const helper = edit && remote && transportOf(edit.config) !== "stdio" ? edit.config.headersHelper : undefined;
  const offered: Transport[] = ["stdio", "http", "sse"];
  if (edit && !offered.includes(transportOf(edit.config))) offered.push(transportOf(edit.config));
  const typeLabelId = `${testId}-type-label`;

  return (
    <form onSubmit={submit} noValidate aria-label={edit ? `Edit ${edit.name}` : "Add a server"} className="space-y-3" data-ext-form="" data-testid={`${testId}-form`}>
      {edit ? (
        <p className="break-words text-xs text-muted-foreground">
          Stored in “{edit.scopeLabel}”{edit.own ? ", on this account only" : ""}. A value shown as ••• keeps what is stored, unless you replace it.
          What you delete is deleted.
        </p>
      ) : (
        <ExtTextField
          label="Name"
          required
          mono
          autoFocus
          value={name}
          onChange={(v) => {
            setName(v);
            setErrors(({ name: _, ...rest }) => rest);
          }}
          error={errors.name}
          description={NAME_HELP}
          testId={`${testId}-name`}
        />
      )}

      {json !== null ? (
        <ExtCodeField
          label="Definition"
          rows={10}
          value={json}
          onChange={(v) => {
            setMoving(null);
            setJson(v);
            setErrors(({ json: _, ...rest }) => rest);
          }}
          error={errors.json}
          description="This server is edited as JSON, because the form cannot show all of it."
          testId={`${testId}-json`}
        />
      ) : (
        <>
          <Field>
            <Label id={typeLabelId} className="block">How Claude reaches it</Label>
            <SegmentedControl
              aria-labelledby={typeLabelId}
              size="sm"
              testId={`${testId}-type`}
              value={fields.transport}
              onChange={(v) => {
                put({ transport: v as Transport });
                setErrors(({ name: n }) => (n ? { name: n } : {}));
              }}
              items={offered.map((t) => ({ value: t, label: TRANSPORT_LABEL[t], testId: `${testId}-type-${t}` }))}
            />
          </Field>
          {remote ? (
            <>
              <ExtTextField label="Address" required mono value={fields.url} onChange={(url) => put({ url })} error={errors.url} placeholder="https://mcp.example.com/mcp" testId={`${testId}-url`} />
              <ExtCodeField label="Headers" rows={2} value={fields.headers} onChange={(headers) => put({ headers })} error={errors.headers} placeholder="X-Api-Key: …" description="One “Name: value” per line. Leave it empty for a server you sign in to." testId={`${testId}-headers`} />
              {helper !== undefined ? (
                <div className="space-y-1 text-xs" data-testid={`${testId}-runs`}>
                  <p className="break-words">{mcpDefinitionNote(edit?.config)}</p>
                  <ExactText strict text={typeof helper === "string" ? helper : (JSON.stringify(helper, null, 2) ?? "")} label="headersHelper" />
                </div>
              ) : null}
              <Disclosure open={moreOpen} onOpenChange={setMoreOpen} label="Sign-in options" note={fields.clientId ? "Client ID set" : undefined} testId={`${testId}-more`}>
                <div className="space-y-3">
                  <ExtTextField label="Client ID" mono value={fields.clientId} onChange={(clientId) => put({ clientId })} testId={`${testId}-client-id`} />
                  <ExtSecretField
                    label="Client secret"
                    value={clientSecret}
                    onChange={setClientSecret}
                    description={edit ? "If this server uses one, type it again: saving replaces the stored entry, and its secret goes with it." : "Only when the server’s owner gave you one."}
                    testId={`${testId}-client-secret`}
                  />
                  <ExtTextField label="Callback port" value={fields.callbackPort} onChange={(callbackPort) => put({ callbackPort })} error={errors.callbackPort} testId={`${testId}-callback-port`} />
                </div>
              </Disclosure>
            </>
          ) : (
            <>
              <ExtTextField label="Command" required mono value={fields.command} onChange={(command) => put({ command })} error={errors.command} placeholder="npx" testId={`${testId}-command`} />
              <ExtCodeField label="Arguments" rows={3} value={fields.args} onChange={(args) => put({ args })} error={errors.args} description="One per line, without quotes." testId={`${testId}-args`} />
              <ExtCodeField label="Environment" rows={2} value={fields.env} onChange={(env) => put({ env })} error={errors.env} placeholder="API_KEY=…" description="One “NAME=value” per line." testId={`${testId}-env`} />
            </>
          )}
        </>
      )}

      {edit ? null : <ScopePicker value={picked} onChange={setPicked} allowed={allowed} testId={`${testId}-scope`} />}
      {moving ? (
        <Notice tone="warning" role="alert" data-testid={`${testId}-moved`}>
          <p className="break-words">{moving.note}</p>
          <p className="break-words">{moving.many ? "Replace or delete them if they should not go there, or save again to send them." : "Replace or delete it if it should not go there, or save again to send it."}</p>
        </Notice>
      ) : null}
      {request.error ? <RequestError title={failure} error={request.error} subject={request.subject} testId={`${testId}-error`} /> : null}
      <FormButtons label={moving ? "Save anyway" : edit ? "Save" : "Add server"} busyLabel={edit ? "Saving…" : "Adding…"} busy={request.busy} onCancel={onClose} testId={testId} />
    </form>
  );
}

/* ── A claude.ai connector ──────────────────────────────────────────────── */

/** Adds a connector to the claude.ai account, which is not a server of Claude's configuration. */
export function ConnectorForm({ scope, context, onClose }: Omit<ServerFormProps, "edit">) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [errors, setErrors] = useState<{ name?: string | null; url?: string | null }>({});
  const subject: ChangeSubject = { what: name.trim() === "" ? "The connector" : `The connector “${subjectText(name.trim())}”`, done: "added" };
  const request = useFormRequest(scope, "connector", "The connector was not added", subject);
  const testId = "claude-ext-servers-connector";

  function submit(e: FormEvent): void {
    e.preventDefault();
    const found = {
      name: nameError(name.trim()),
      url: /^https?:\/\/[^\s/]/i.test(url.trim()) ? null : "Start the address with http:// or https://.",
    };
    setErrors(found);
    if (found.name || found.url) return;
    void request.send<ExtChangeResult>(() => api.addClaudeExtConnector(scope, { name: name.trim(), url: url.trim() }), (result, mounted) => {
      reportChange(`The connector “${name.trim()}” is added`, result);
      if (mounted) onClose();
    });
  }

  const who: ReactNode = context?.email ? <> ({context.email})</> : null;
  return (
    <form onSubmit={submit} noValidate aria-label="Add a claude.ai connector" className="space-y-3" data-testid={`${testId}-form`}>
      <p className="break-words text-xs text-muted-foreground">
        A connector is kept in the claude.ai account of {context?.harnessLabel ?? "this account"}{who}, not on this computer. It also appears in Claude’s other apps.
      </p>
      <ExtTextField label="Name" required mono autoFocus value={name} onChange={(v) => { setName(v); setErrors((x) => ({ ...x, name: null })); }} error={errors.name} description={NAME_HELP} testId={`${testId}-name`} />
      <ExtTextField label="Address" required mono value={url} onChange={(v) => { setUrl(v); setErrors((x) => ({ ...x, url: null })); }} error={errors.url} placeholder="https://mcp.example.com/mcp" testId={`${testId}-url`} />
      {request.error ? <RequestError title="The connector was not added" error={request.error} subject={request.subject} testId={`${testId}-error`} /> : null}
      <FormButtons label="Add connector" busyLabel="Adding…" busy={request.busy} onCancel={onClose} testId={testId} />
    </form>
  );
}
