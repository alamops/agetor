import { useEffect, useId, useRef, useState } from "react";
import { Check, ChevronLeft, ExternalLink, Plug, Plus, RefreshCw, Terminal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { Field, FieldDescription, FieldLabel, fieldDescriptionId } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Notice } from "@/components/ui/notice";
import { SearchInput } from "@/components/ui/search-input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { type ConnectionForm, connectionForm, connectionInput, connectionSays, stays, withLevel } from "@/lib/connection-form";
import { addConnection, checkConnection, removeConnection, signInConnection, signOutConnection, updateConnection, useConnections } from "@/lib/connections";
import { useCrews } from "@/lib/crews";
import { IDENTIFIER_INPUT_PROPS } from "@/lib/identifier-input";
import { openLink } from "@/lib/open-link";
import { cn } from "@/lib/utils";
import {
  type Connection, CONNECTION_AUTHS, CONNECTION_LEVEL_LABEL, CONNECTION_LEVELS, CONNECTION_LIMITS, connectionLevelOf, type ConnectionAuth, type ConnectionLevel,
  type ConnectionTool, type CrewConnection, NEW_CREW_CONNECTION, type Service, serviceOf, SERVICES, SIGN_IN_REDIRECT,
} from "../../../shared/connections.ts";
import { SettingRow, SettingsCard } from "./SettingRow";

const AUTH_LABEL: Record<ConnectionAuth, string> = { oauth: "Sign in in the browser", key: "With a key", none: "No sign-in" };
const LEVEL_ITEMS = CONNECTION_LEVELS.map((value) => ({ value, label: CONNECTION_LEVEL_LABEL[value] }));
/** More than this are searched, not read. */
const MANY_TOOLS = 12;

type View = { at: "choose" } | { at: "form"; service: Service | null; id: string | null } | { at: "one"; id: string; problem?: string };

interface Props {
  /** The connections of the project. */
  value: CrewConnection[];
  /** The one to open; null to connect another. */
  id: string | null;
  /** Changes the list as it is by then. */
  onChange: (edit: (now: CrewConnection[]) => CrewConnection[]) => void;
  /** Why the last change could not be saved. */
  saveError: string | null;
  onClose: () => void;
}

const put = (now: CrewConnection[], entry: CrewConnection): CrewConnection[] =>
  now.some((v) => v.connectionId === entry.connectionId) ? now.map((v) => (v.connectionId === entry.connectionId ? entry : v)) : [...now, entry];

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Connect an MCP server to a project, and say what its agents may do there (docs/architecture/connections.md). Every change is saved as it is made. */
export function ConnectionDialog({ value, id, onChange, saveError, onClose }: Props) {
  const uid = useId();
  const { connections, loaded, error } = useConnections();
  const [view, setView] = useState<View>(id ? { at: "one", id } : { at: "choose" });
  const shown = view.at === "choose" ? undefined : connections.find((c) => c.id === view.id);
  const use = (connectionId: string, problem?: string) => {
    onChange((now) => (now.some((v) => v.connectionId === connectionId) ? now : [...now, { connectionId, ...NEW_CREW_CONNECTION }]));
    setView({ at: "one", id: connectionId, problem });
  };
  // What had the focus went with the view before.
  const title = useRef<HTMLHeadingElement>(null);
  const first = useRef(view);
  useEffect(() => {
    if (view !== first.current) title.current?.focus();
  }, [view]);
  const service = view.at === "form" ? view.service : null;
  return (
    <Dialog open onClose={onClose} labelledBy={`${uid}-title`} closeOnBackdrop={false} className="flex max-h-[calc(100vh-2rem)] w-[38rem] max-w-[92vw] flex-col p-0">
      <DialogHeader>
        <div className="min-w-0">
          <DialogTitle ref={title} tabIndex={-1} id={`${uid}-title`} className="flex items-center gap-2 outline-none">
            <Plug className="size-4 shrink-0" aria-hidden />
            <span className="min-w-0 truncate">{view.at === "choose" ? "Connect an MCP server" : (shown?.name ?? service?.name ?? (view.at === "form" ? "Another server" : "MCP server"))}</span>
          </DialogTitle>
          <DialogDescription>
            {view.at === "choose" ? "The agents of this project can then use it, on every harness. You connect a service once, and other projects can use it too."
              : view.at === "form" ? (service?.what ?? "Any MCP server with an address, or a program on this computer.")
              : "What the agents of this project may do with it."}
          </DialogDescription>
        </div>
      </DialogHeader>
      {view.at === "choose" ? (
        <Choose
          connected={connections.filter((c) => !value.some((v) => v.connectionId === c.id))}
          onUse={use}
          onNew={(s) => setView({ at: "form", service: s, id: null })}
          onClose={onClose}
        />
      ) : view.at === "form" ? (
        <Connect
          key={view.id ?? service?.id ?? "own"}
          service={view.service}
          from={shown}
          taken={connections.map((c) => c.name)}
          onBack={() => setView(view.id ? { at: "one", id: view.id } : { at: "choose" })}
          onDone={use}
        />
      ) : shown ? (
        <One
          connection={shown}
          problem={view.at === "one" ? view.problem : undefined}
          saveError={saveError}
          value={value.find((v) => v.connectionId === shown.id) ?? { connectionId: shown.id, ...NEW_CREW_CONNECTION, read: "off", change: "off" }}
          onChange={(next) => onChange((now) => put(now, next))}
          onEdit={() => setView({ at: "form", service: serviceOf(shown.service), id: shown.id })}
          onGone={() => {
            onChange((now) => now.filter((v) => v.connectionId !== shown.id));
            onClose();
          }}
          onClose={onClose}
        />
      ) : (
        <>
          <DialogBody>{error && !loaded ? <Notice tone="danger">It can't be read: {error}</Notice> : <p className="text-sm text-muted-foreground">{loaded ? "It was removed." : "Loading…"}</p>}</DialogBody>
          <DialogFooter><Button onClick={onClose}>Close</Button></DialogFooter>
        </>
      )}
    </Dialog>
  );
}

const CARD = "flex min-w-0 items-center gap-2.5 rounded-md border border-border px-3 py-2 text-left transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function Choice({ title, what, icon, onClick, testId }: { title: string; what: string; icon: React.ReactNode; onClick: () => void; testId: string }) {
  return (
    <li className="min-w-0">
      <button type="button" className={cn(CARD, "h-full w-full")} onClick={onClick} data-testid={testId}>
        <span aria-hidden className="shrink-0 text-muted-foreground">{icon}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm">{title}</span>
          <span className="block text-2xs text-muted-foreground">{what}</span>
        </span>
      </button>
    </li>
  );
}

function Choose({ connected, onUse, onNew, onClose }: { connected: Connection[]; onUse: (id: string) => void; onNew: (service: Service | null) => void; onClose: () => void }) {
  return (
    <>
      <DialogBody className="space-y-4">
        {connected.length > 0 && (
          <section className="space-y-1.5" aria-label="Connected already">
            <h3 className="text-xs font-medium text-muted-foreground">Connected already</h3>
            <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {connected.map((c) => (
                <Choice key={c.id} title={c.name} what={connectionSays(c).text} icon={<Plus className="size-4" />} onClick={() => onUse(c.id)} testId={`connection-use-${c.name}`} />
              ))}
            </ul>
          </section>
        )}
        <section className="space-y-1.5" aria-label="Services">
          <h3 className="text-xs font-medium text-muted-foreground">{connected.length > 0 ? "Connect another" : "Services"}</h3>
          <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {SERVICES.map((s) => <Choice key={s.id} title={s.name} what={s.what} icon={<Plug className="size-4" />} onClick={() => onNew(s)} testId={`connection-new-${s.id}`} />)}
            <Choice title="Another server…" what="Any MCP server, by its address or its command" icon={<Terminal className="size-4" />} onClick={() => onNew(null)} testId="connection-new-own" />
          </ul>
        </section>
      </DialogBody>
      <DialogFooter><Button variant="ghost" onClick={onClose}>Cancel</Button></DialogFooter>
    </>
  );
}

/** Says a secret is there without showing it. */
const KEEPS = "Saved. Leave it empty to keep it.";

function Connect({ service, from, taken, onBack, onDone }: { service: Service | null; from?: Connection; taken: string[]; onBack: () => void; onDone: (id: string, problem?: string) => void }) {
  const uid = useId();
  const [form, setForm] = useState<ConnectionForm>(() => connectionForm(service, taken, from));
  const [more, setMore] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<ConnectionForm>) => {
    setForm((cur) => ({ ...cur, ...patch }));
    setError(null);
  };
  const auths = service?.auths ?? CONNECTION_AUTHS;
  const kept = stays(form, from);
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => void (gone.current = true);
  }, []);
  const save = async () => {
    const input = connectionInput(form, service, from);
    if ("error" in input) return setError(input.error);
    setSaving(true);
    try {
      let saved = from ? await updateConnection(from.id, input.value) : await addConnection(input.value);
      // One that was signed in may still be.
      if (from && saved.auth === "oauth" && saved.state !== "ready") saved = await checkConnection(saved.id);
      if (gone.current) return;
      // Signing in is the next thing to do anyway.
      const waits = saved.auth === "oauth" && saved.state !== "ready" && (!from || saved.state === "sign-in");
      const problem = waits ? await signInConnection(saved.id).then(() => undefined, why) : undefined;
      if (!gone.current) onDone(saved.id, problem);
    } catch (e) {
      setError(why(e));
      setSaving(false);
    }
  };
  /** A line of text of the form with its label. */
  const line = (key: "name" | "url" | "key" | "account" | "command" | "clientId" | "clientSecret" | "scopes", label: string, says?: React.ReactNode, props: React.ComponentProps<typeof Input> = {}) => (
    <Field controlId={`${uid}-${key}`}>
      <FieldLabel>{label}</FieldLabel>
      <Input id={`${uid}-${key}`} data-testid={`connection-${key}`} value={form[key]} onChange={(e) => set({ [key]: e.target.value })} aria-describedby={says ? fieldDescriptionId(`${uid}-${key}`) : undefined} {...IDENTIFIER_INPUT_PROPS} {...props} />
      {says && <FieldDescription>{says}</FieldDescription>}
    </Field>
  );
  const secret = { type: "password", autoComplete: "off", maxLength: CONNECTION_LIMITS.secret };
  const lines = (key: "headers" | "variables", label: string, placeholder: string) => (
    <Field controlId={`${uid}-${key}`}>
      <FieldLabel>{label}</FieldLabel>
      <Textarea id={`${uid}-${key}`} data-testid={`connection-${key}`} value={form[key]} rows={3} placeholder={placeholder} className="font-mono text-xs" onChange={(e) => set({ [key]: e.target.value })} aria-describedby={fieldDescriptionId(`${uid}-${key}`)} {...IDENTIFIER_INPUT_PROPS} />
      <FieldDescription>{kept.secrets ? `Saved: ${from!.secrets.join(", ")}. Leave it empty to keep that. What you type replaces all of it.` : "One on each line. Kept in a file only you can read, and never shown to an agent."}</FieldDescription>
    </Field>
  );
  const name = line("name", "Name", "Agents see this name.", { maxLength: CONNECTION_LIMITS.name, placeholder: "Our wiki" });
  const address = line("url", "Address", service?.urlHint, { maxLength: CONNECTION_LIMITS.url, placeholder: "https://example.com/mcp" });
  const ownApp = (
    <>
      {line("clientId", "Client ID")}
      {!service?.ownApp && line("clientSecret", "Client secret", kept.clientSecret ? KEEPS : "Only if the service gave you one.", secret)}
    </>
  );
  return (
    <>
      <DialogBody className="space-y-4">
        {service?.note && <Notice tone="info">{service.note}</Notice>}
        {!kept.server && <Notice tone="warning" role="status">This is another server. Agetor forgets what was saved for the old one, and changes there wait for your OK again.</Notice>}
        {!service && (
          <>
            {name}
            <SegmentedControl
              aria-label="Where it is" columns={2} size="sm" value={form.kind}
              items={[{ value: "address", label: "At an address", testId: "connection-address" }, { value: "program", label: "A program on this computer", testId: "connection-program" }]}
              onChange={(kind) => set({ kind: kind as ConnectionForm["kind"] })}
            />
          </>
        )}
        {form.kind === "program" ? (
          <>
            {line("command", "Command", "Agetor starts it when an agent needs it, with your rights on this computer.", { placeholder: "npx -y some-mcp-server", className: "font-mono text-xs" })}
            {lines("variables", "Environment variables", "API_KEY=…")}
          </>
        ) : (
          <>
            {!service && address}
            {auths.length > 1 && (
              <SegmentedControl
                aria-label="How to sign in" columns={auths.length} size="sm" value={form.auth}
                items={auths.map((a) => ({ value: a, label: AUTH_LABEL[a], testId: `connection-auth-${a}` }))}
                onChange={(auth) => set({ auth: auth as ConnectionAuth })}
              />
            )}
            {form.auth === "oauth" && service?.ownApp && (
              <>
                <ol className="list-decimal space-y-1 pl-5 text-sm">{service.ownApp.steps.map((step) => <li key={step}>{step}</li>)}</ol>
                <Button type="button" size="sm" variant="outline" onClick={() => openLink(service.ownApp!.createUrl)} data-testid="connection-create-app"><ExternalLink className="size-3.5" aria-hidden /> Create the app in {service.name}</Button>
                {ownApp}
              </>
            )}
            {form.auth === "key" && (service?.key ? (
              <>
                {service.key.account && line("account", service.key.account, kept.secrets && "Saved with the key.")}
                {line("key", service.key.label, kept.secrets ? KEEPS : <>Make one in {service.key.where}. <button type="button" className="font-medium text-primary underline-offset-4 hover:underline" onClick={() => openLink(service.key!.url)}>Open the page</button></>, secret)}
              </>
            ) : lines("headers", "Headers", "Authorization: Bearer …"))}
            {(service || form.auth === "oauth") && (
              <Disclosure open={more} onOpenChange={setMore} label={service ? "Name and address" : "The service asks for an app of your own"} testId="connection-more">
                <div className="space-y-4">
                  {service ? <>{name}{address}</> : (
                    <>
                      <p className="text-xs text-muted-foreground">Most services need nothing here. If this one does, make an app there, with <code className="select-all font-mono">{SIGN_IN_REDIRECT}</code> as its redirect address.</p>
                      {ownApp}
                      {line("scopes", "Scopes", "With a space between them. Empty: what the service asks for.")}
                    </>
                  )}
                </div>
              </Disclosure>
            )}
          </>
        )}
        {error && <Notice tone="danger">{error}</Notice>}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" className="mr-auto" onClick={onBack}><ChevronLeft className="size-4" aria-hidden /> Back</Button>
        <Button onClick={() => void save()} blocked={saving} data-testid="connection-save">{from ? "Save" : form.kind === "address" && form.auth === "oauth" ? "Sign in" : "Connect"}</Button>
      </DialogFooter>
    </>
  );
}

function One({ connection: c, problem, saveError, value, onChange, onEdit, onGone, onClose }: {
  connection: Connection;
  /** Why the sign-in could not begin. */
  problem?: string;
  saveError: string | null;
  value: CrewConnection;
  onChange: (next: CrewConnection) => void;
  onEdit: () => void;
  onGone: () => void;
  onClose: () => void;
}) {
  const uid = useId();
  const confirm = useConfirm();
  const { crews } = useCrews();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(problem ?? null);
  const run = (what: () => Promise<unknown>) => {
    setBusy(true);
    setFailed(null);
    void what().catch((e: unknown) => setFailed(why(e))).finally(() => setBusy(false));
  };
  const remove = async () => {
    const others = crews.filter((crew) => crew.connections.some((x) => x.connectionId === c.id)).map((crew) => crew.name);
    const ok = await confirm({
      title: `Remove ${c.name} from Agetor?`,
      description: `Agetor forgets how to sign in to it.${others.length > 0 ? ` These projects can't use it any more: ${others.join(", ")}.` : ""}`,
      confirmLabel: "Remove",
      variant: "destructive",
    });
    if (ok) run(() => removeConnection(c.id).then(onGone));
  };
  return (
    <>
      <DialogBody className="space-y-5">
        {c.state === "ready" ? (
          <p className="flex items-center gap-1.5 text-sm text-success" data-testid="connection-state"><Check className="size-4 shrink-0" aria-hidden /> Connected{c.auth === "oauth" && ", and signed in"}</p>
        ) : c.state === "sign-in" ? (
          <Notice tone="warning" role="status" data-testid="connection-state" action={<Button size="sm" variant="outline" onClick={() => run(() => signInConnection(c.id))} blocked={busy} data-testid="connection-sign-in">Sign in</Button>}>
            <p className="font-medium">It waits for you to sign in</p>
            {c.problem && <p className="[overflow-wrap:anywhere]">{c.problem}</p>}
            <p>The page of the service opens in your browser. This window follows when you are done there.</p>
          </Notice>
        ) : c.state === "failed" ? (
          <Notice tone="danger" data-testid="connection-state" action={<Button size="sm" variant="outline" onClick={() => run(() => checkConnection(c.id))} blocked={busy}>Try again</Button>}>
            <p className="font-medium">Agetor can't reach it</p>
            <p className="[overflow-wrap:anywhere]">{c.problem}</p>
          </Notice>
        ) : <p className="text-sm text-muted-foreground" role="status" data-testid="connection-state">Connecting…</p>}
        {failed && c.state !== "ready" && <Notice tone="danger">{failed}</Notice>}
        {saveError && <Notice tone="danger">Not saved: {saveError}</Notice>}

        <SettingsCard>
          <SettingRow label="Read" labelId={`${uid}-read`} what="Tools that only look something up.">
            <Levels labelId={`${uid}-read`} testId="connection-read" value={value.read} onChange={(read) => onChange(withLevel(value, "read", read, c.tools))} />
          </SettingRow>
          <SettingRow label="Change" labelId={`${uid}-change`} what="All other tools, such as sending a message or closing an issue.">
            <Levels labelId={`${uid}-change`} testId="connection-change" value={value.change} onChange={(change) => onChange(withLevel(value, "change", change, c.tools))} />
          </SettingRow>
          <SettingRow
            label="Trust what it says"
            controlId={`${uid}-trust`}
            what={value.trusted
              ? "What is written there doesn't hold anything up."
              : "Off: what others write there can hide instructions, so after an agent read some, its changes wait for your OK. Turn it on if you trust everybody who writes there."}
          >
            <Switch id={`${uid}-trust`} checked={value.trusted} onCheckedChange={(trusted) => onChange({ ...value, trusted })} aria-describedby={fieldDescriptionId(`${uid}-trust`)} data-testid="connection-trust" />
          </SettingRow>
        </SettingsCard>
        {(c.tools.length > 0 || Object.keys(value.tools).length > 0) && <Tools tools={c.tools} value={value} onChange={onChange} />}

        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => run(() => checkConnection(c.id))} blocked={busy}><RefreshCw className="size-3.5" aria-hidden /> Read its tools again</Button>
          <Button size="sm" variant="outline" onClick={onEdit} data-testid="connection-edit">Change the connection</Button>
          {c.auth === "oauth" && c.state === "ready" && <Button size="sm" variant="outline" onClick={() => run(() => signOutConnection(c.id))} blocked={busy}>Sign out</Button>}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" className="mr-auto text-danger hover:text-danger" onClick={() => void remove()} blocked={busy} data-testid="connection-remove">Remove from Agetor…</Button>
        <Button onClick={onClose} data-testid="connection-done">Done</Button>
      </DialogFooter>
    </>
  );
}

function Levels({ labelId, testId, value, onChange, size = "sm" }: { labelId: string; testId: string; value: ConnectionLevel; onChange: (level: ConnectionLevel) => void; size?: "sm" | "xs" }) {
  return (
    <SegmentedControl
      size={size}
      {...(size === "sm" ? { columns: 3, className: "w-60 [&>button]:px-1" } : {})}
      aria-labelledby={labelId}
      value={value}
      items={LEVEL_ITEMS.map((item) => ({ ...item, testId: `${testId}-${item.value}` }))}
      onChange={(level) => onChange(level as ConnectionLevel)}
    />
  );
}

/** Every tool with what is allowed. One that is set to what its group says follows its group again. */
function Tools({ tools, value, onChange }: { tools: ConnectionTool[]; value: CrewConnection; onChange: (next: CrewConnection) => void }) {
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const words = query.trim().toLowerCase();
  const own = Object.keys(value.tools).length;
  /** Set apart once, and no longer among its tools. It could come back. */
  const gone = Object.keys(value.tools).filter((name) => !tools.some((t) => t.name === name));
  const set = (tool: ConnectionTool, level: ConnectionLevel) => {
    const { [tool.name]: _, ...rest } = value.tools;
    onChange({ ...value, tools: level === (tool.reads ? value.read : value.change) ? rest : { ...rest, [tool.name]: level } });
  };
  return (
    <Disclosure open={open} onOpenChange={setOpen} label={`Its tools (${tools.length})`} note={own > 0 ? `${own} set apart` : "All as above"} testId="connection-tools">
      <div className="space-y-2">
        <p className="text-2xs text-muted-foreground">Which tools only read is what the server says about them.</p>
        {tools.length > MANY_TOOLS && <SearchInput dictate="search" value={query} onValueChange={setQuery} placeholder="Search tools" aria-label="Search tools" />}
        <ul className="divide-y divide-border rounded-md border border-border">
          {tools.filter((t) => `${t.name} ${t.description}`.toLowerCase().includes(words)).map((tool) => {
            const id = `${uid}-${tool.name}`;
            return (
              <li key={tool.name} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-3 py-2" data-testid="connection-tool">
                <div className="min-w-0 flex-1 basis-48">
                  <p id={id} className="truncate font-mono text-xs" title={tool.name}>{tool.name}</p>
                  <p className="line-clamp-2 text-2xs text-muted-foreground" title={tool.description}>{tool.reads ? "Reads. " : ""}{tool.description}</p>
                </div>
                <Levels size="xs" labelId={id} testId={`connection-tool-${tool.name}`} value={connectionLevelOf(value, tool)} onChange={(level) => set(tool, level)} />
              </li>
            );
          })}
          {gone.filter((name) => name.toLowerCase().includes(words)).map((name) => (
            <li key={name} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-3 py-2">
              <div className="min-w-0 flex-1 basis-48">
                <p className="truncate font-mono text-xs" title={name}>{name}</p>
                <p className="text-2xs text-muted-foreground">Not there any more. If it comes back: {CONNECTION_LEVEL_LABEL[value.tools[name]!].toLowerCase()}.</p>
              </div>
              <Button size="sm" variant="ghost" onClick={() => onChange({ ...value, tools: Object.fromEntries(Object.entries(value.tools).filter(([t]) => t !== name)) })} aria-label={`Forget ${name}`}>Forget</Button>
            </li>
          ))}
        </ul>
      </div>
    </Disclosure>
  );
}
