import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Notice } from "@/components/ui/notice";
import { api } from "@/lib/api";
import { allowedScopes } from "@/lib/claude-ext-view";
import { mcpDefinitionNote, redactUrl, type ExtConfigScope, type McpServerDefinition, type ServerAddResponse } from "../../../shared/claude-ext.ts";
import { escapeControlChars } from "../../../shared/terminal-text.ts";
import { looksLikeMcpJson, parseClaudeMcpAddLine, parseMcpJsonPaste } from "../../../shared/claude-ext-parse.ts";
import { freeText, subjectText, type ChangeSubject } from "./common.tsx";
import { ExtCodeField, ExtSecretField, ExtTextField } from "./fields.tsx";
import { ScopePicker, scopeChoice } from "./ScopePicker.tsx";
import { FormButtons, RequestError, nameError, reportChange, useFormRequest, type ServerFormProps } from "./ServerForm.tsx";

interface PastedServer {
  name: string | null;
  target: string;
  /** What it does when it starts. */
  note: string;
}

export type Pasted =
  | { kind: "empty" }
  | { kind: "error"; error: string }
  | {
      kind: "servers";
      source: "json" | "line";
      /** `name` is null for a definition that carries none: the user is asked. */
      servers: PastedServer[];
      /** What the line asks for. */
      scope?: ExtConfigScope;
      /** `required`: the line has `--client-secret`. `optional`: it has a client ID, so it may have a secret too. */
      clientSecret: "required" | "optional" | null;
    }
  | { kind: "connector"; name: string; url: string };

/** What starts or where it is, on one line, without arguments: those can hold a secret. */
const targetOf = (d: McpServerDefinition): string => (typeof d.url === "string" ? redactUrl(d.url) : String(d.command));

const pastedServer = (name: string | null, d: McpServerDefinition): PastedServer => ({ name, target: targetOf(d), note: mcpDefinitionNote(d) });

const hasClientId = (d: McpServerDefinition): boolean => {
  const { oauth } = d as { oauth?: unknown };
  return typeof oauth === "object" && oauth !== null && "clientId" in oauth;
};

/** What an add of what was pasted changes, for when nobody knows whether it did: the names, with `nameGiven` for one that has none. */
export function pastedSubject(pasted: Pasted, nameGiven: string): ChangeSubject {
  if (pasted.kind === "connector") return { what: `The connector “${subjectText(pasted.name)}”`, done: "added" };
  const servers = pasted.kind === "servers" ? pasted.servers : [];
  const names = servers.map((s) => (s.name ?? nameGiven).trim()).filter((n) => n !== "");
  if (names.length === 1) return { what: `The server “${subjectText(names[0]!)}”`, done: "added" };
  if (names.length > 1) return { what: `The servers ${names.map((n) => `“${subjectText(n, 40)}”`).join(", ")}`, done: "added" };
  return { what: servers.length === 1 ? "The pasted server" : "The pasted servers", done: "added" };
}

/** Reads what was pasted: JSON when it looks like it (`looksLikeMcpJson`), else a `claude mcp add` line. */
export function readPasted(text: string): Pasted {
  const value = text.trim();
  if (value === "") return { kind: "empty" };
  if (looksLikeMcpJson(value)) {
    const read = parseMcpJsonPaste(value);
    if (!read.ok) return { kind: "error", error: read.error };
    const only = read.servers.length === 1 ? read.servers[0]!.definition : null;
    return {
      kind: "servers",
      source: "json",
      servers: read.servers.map((s) => pastedServer(s.name, s.definition)),
      clientSecret: only && hasClientId(only) ? "optional" : null,
    };
  }
  const line = parseClaudeMcpAddLine(value);
  if (!line.ok) return { kind: "error", error: line.error };
  if (line.kind === "connector") return { kind: "connector", name: line.name, url: line.url };
  return {
    kind: "servers",
    source: "line",
    servers: [pastedServer(line.name, line.definition)],
    ...(line.scope ? { scope: line.scope } : {}),
    clientSecret: line.needsClientSecret ? "required" : hasClientId(line.definition) ? "optional" : null,
  };
}

/** Adds servers from pasted JSON or a pasted `claude mcp add` line. What was understood is shown before it is added. */
export function ServerPasteForm({ scope, context, onClose }: Omit<ServerFormProps, "edit">) {
  const [text, setText] = useState("");
  const [name, setName] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [picked, setPicked] = useState<ExtConfigScope | null>(null);
  const [tried, setTried] = useState(false);
  const [partly, setPartly] = useState<Pick<ServerAddResponse, "added" | "failed"> | null>(null);
  const testId = "claude-ext-servers-paste";

  const pasted = useMemo(() => readPasted(text), [text]);
  // The same key as the form's, so the two never add at once.
  const request = useFormRequest(scope, "add", pasted.kind === "connector" ? "The connector was not added" : "The servers were not added", pastedSubject(pasted, name.trim()));
  /** The server the typed secret is for: another one must not get it. */
  const secretFor = pasted.kind === "servers" ? JSON.stringify(pasted.servers) : "";
  useEffect(() => setClientSecret(""), [secretFor]);
  const allowed = allowedScopes(context);
  const asked = pasted.kind === "servers" ? pasted.scope : undefined;
  const to = scopeChoice(picked ?? asked, allowed);
  const needsName = pasted.kind === "servers" && pasted.servers.some((s) => s.name === null);
  const secret = pasted.kind === "servers" ? pasted.clientSecret : null;

  const textError = pasted.kind === "error" ? pasted.error : tried && pasted.kind === "empty" ? "Paste something first." : null;
  const wrongName = tried && needsName ? nameError(name.trim()) : null;
  const wrongSecret = tried && secret === "required" && clientSecret === "" ? "The line uses --client-secret. Type the secret here." : null;

  function submit(e: FormEvent): void {
    e.preventDefault();
    setTried(true);
    if (pasted.kind === "empty" || pasted.kind === "error") return;
    if ((needsName && nameError(name.trim())) || (secret === "required" && clientSecret === "")) return;
    setPartly(null);
    const value = text.trim();
    const body = {
      ...(pasted.kind === "servers" && pasted.source === "json" ? { json: value } : { line: value }),
      ...(needsName ? { name: name.trim() } : {}),
      // A connector belongs to the account and takes no scope.
      ...(pasted.kind === "servers" ? { scope: to } : {}),
      ...(secret !== null && clientSecret !== "" ? { clientSecret } : {}),
    };
    void request.send<ServerAddResponse>(() => api.addClaudeExtServer(scope, body), (result, mounted) => {
      const names = result.added.map((n) => `“${n}”`).join(", ");
      const failed = result.failed.map((f) => `${f.name}: ${f.error}`).join("\n");
      if (failed && !mounted) {
        reportChange(`${names} added, others were not`, { ...result, note: [result.note, failed].filter(Boolean).join("\n") });
        return;
      }
      reportChange(`${names} ${result.added.length === 1 ? "is" : "are"} added`, result);
      if (!mounted) return;
      if (failed) setPartly(result);
      else onClose();
    });
  }

  return (
    <form onSubmit={submit} noValidate aria-label="Paste a server" className="space-y-3" data-testid={`${testId}-form`}>
      <ExtCodeField
        label="Command line or JSON"
        required
        autoFocus
        rows={6}
        value={text}
        onChange={setText}
        error={textError}
        placeholder={'claude mcp add docs --transport http https://mcp.example.com/mcp\n\nor {"mcpServers": {…}}'}
        description="Paste what the server’s instructions give you. Nothing is run to read it."
        testId={`${testId}-text`}
      />
      {pasted.kind === "servers" ? (
        <Notice tone="info" data-testid={`${testId}-preview`}>
          <p>{pasted.servers.length === 1 ? "This adds one server:" : `This adds ${pasted.servers.length} servers:`}</p>
          <ul className="max-h-40 space-y-0.5 overflow-y-auto">
            {pasted.servers.map((s, i) => (
              <li key={s.name ?? i} className="break-all">
                <span className="font-medium">{s.name ?? "No name yet"}</span> <span className="font-mono text-2xs">{escapeControlChars(s.target)}</span>
                <p className="break-words">{s.note}</p>
              </li>
            ))}
          </ul>
        </Notice>
      ) : pasted.kind === "connector" ? (
        <Notice tone="info" data-testid={`${testId}-preview`}>
          <p className="break-words">This adds the connector “{pasted.name}” to the account on claude.ai, not to this computer. Its address:</p>
          <p className="max-h-40 overflow-y-auto break-all font-mono text-2xs">{escapeControlChars(redactUrl(pasted.url))}</p>
        </Notice>
      ) : null}
      {needsName ? (
        <ExtTextField label="Name" required mono value={name} onChange={setName} error={wrongName} description="The JSON does not name the server." testId={`${testId}-name`} />
      ) : null}
      {secret !== null ? (
        <ExtSecretField label="Client secret" required={secret === "required"} value={clientSecret} onChange={setClientSecret} error={wrongSecret} testId={`${testId}-client-secret`} />
      ) : null}
      {pasted.kind === "connector" ? null : (
        <ScopePicker
          value={picked ?? asked ?? null}
          onChange={setPicked}
          allowed={allowed}
          testId={`${testId}-scope`}
          description={picked === null && asked !== undefined && asked !== to ? `The line asks for the scope “${asked}”, which is not possible from here.` : undefined}
        />
      )}
      {partly ? (
        <Notice tone="warning" data-testid={`${testId}-partly`}>
          <p className="break-words">Added: {partly.added.join(", ")}. These were not:</p>
          <ul className="space-y-0.5">
            {partly.failed.map((f) => (
              <li key={f.name} className="whitespace-pre-line break-words"><span className="font-medium">{f.name}</span>: {freeText(f.error)}</li>
            ))}
          </ul>
        </Notice>
      ) : null}
      {request.error ? <RequestError title="Nothing was added" error={request.error} subject={request.subject} testId={`${testId}-error`} /> : null}
      <FormButtons label={pasted.kind === "connector" ? "Add connector" : "Add"} busyLabel="Adding…" busy={request.busy} onCancel={onClose} testId={testId} />
    </form>
  );
}
