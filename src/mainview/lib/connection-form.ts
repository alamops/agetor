/** What the user fills in to connect an MCP server, and what comes of it (docs/architecture/connections.md). Pure. */
import { shellWords } from "../../shared/claude-ext-parse.ts";
import {
  type Connection, CONNECTION_LEVEL_LABEL, CONNECTION_LEVELS, type ConnectionAuth, type ConnectionInput, type ConnectionLevel, connectionProblem, type ConnectionTool, connectionUrlProblem,
  type CrewConnection, keyHeader, serverOf, type Service,
} from "../../shared/connections.ts";

export interface ConnectionForm {
  name: string;
  kind: "address" | "program";
  url: string;
  auth: ConnectionAuth;
  /** A service with a key of its own asks for that; every other server for the headers. */
  key: string;
  account: string;
  headers: string;
  command: string;
  variables: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
}

const quoted = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

/** The form as it opens: for a service, for one of the user's own, or for a connection that is there. */
export function connectionForm(service: Service | null, taken: readonly string[], from?: Connection): ConnectionForm {
  const free = (name: string): string => {
    const used = new Set(taken.map((t) => t.toLowerCase()));
    for (let n = 1; ; n++) {
      const candidate = n === 1 ? name : `${name} ${n}`;
      if (!used.has(candidate.toLowerCase())) return candidate;
    }
  };
  return {
    name: from?.name ?? (service ? free(service.name) : ""),
    kind: from?.command ? "program" : "address",
    url: from ? (from.url ?? "") : (service?.url ?? ""),
    auth: from?.auth ?? service?.auths[0] ?? "oauth",
    key: "", account: "", headers: "", variables: "", clientSecret: "",
    command: from?.command?.map(quoted).join(" ") ?? "",
    clientId: from?.clientId ?? "",
    scopes: from?.scopes ?? service?.ownApp?.scopes ?? "",
  };
}

/** One name and value on each line. */
function pairs(text: string, between: ":" | "="): { ok: true; pairs: Record<string, string> } | { ok: false; error: string } {
  const out: [string, string][] = [];
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const at = line.indexOf(between);
    if (at < 1) return { ok: false, error: `Line ${i + 1} has no "${between}" after a name.` };
    out.push([line.slice(0, at).trim(), line.slice(at + 1).trim()]);
  }
  return { ok: true, pairs: Object.fromEntries(out) };
}

export interface Stays {
  /** The form is still about the server that is connected. */
  server: boolean;
  /** Its key or variables stay when nothing is typed. */
  secrets: boolean;
  /** So does the secret of the user's own app. */
  clientSecret: boolean;
}

/** What is left of what is secret about `from`, with the form as it is now. The core decides the same (`updateConnection`). */
export function stays(form: ConnectionForm, from?: Connection): Stays {
  if (!from) return { server: true, secrets: false, clientSecret: false };
  const url = form.url.trim();
  const line = form.kind === "program" ? shellWords(form.command) : null;
  const now = line ? (line.ok ? serverOf({ url: null, command: line.words }) : null) : connectionUrlProblem(url) ? null : serverOf({ url, command: null });
  const server = now === serverOf(from);
  const same = server && (form.kind === "program" ? "none" : form.auth) === from.auth;
  return { server, secrets: same && from.secrets.length > 0, clientSecret: same && from.clientSecret && form.clientId.trim() === (from.clientId ?? "") };
}

/** What is sent for the form, or what is missing in it. `from` is the connection being changed: what is secret about it stays unless it is typed again. */
export function connectionInput(form: ConnectionForm, service: Service | null, from?: Connection): { value: ConnectionInput } | { error: string } {
  const name = form.name.trim();
  if (!name) return { error: "Give it a name." };
  const base = { name, service: service?.id ?? null };
  if (form.kind === "program") {
    const line = shellWords(form.command);
    if (!line.ok) return { error: line.error };
    if (line.words.length === 0) return { error: "Say which program to start." };
    const variables = pairs(form.variables, "=");
    if (!variables.ok) return { error: variables.error };
    const value: ConnectionInput = { ...base, url: null, command: line.words, auth: "none", ...(form.variables.trim() ? { secrets: variables.pairs } : {}) };
    const problem = connectionProblem(value);
    return problem ? { error: problem } : { value };
  }
  const url = form.url.trim();
  if (!url) return { error: "Give the address of the server." };
  const value: ConnectionInput = { ...base, url, command: null, auth: form.auth };
  if (form.auth === "key") {
    if (service?.key) {
      if (form.key.trim()) {
        if (service.key.scheme === "basic" && !form.account.trim()) return { error: `${service.key.account} is missing.` };
        value.secrets = keyHeader(service.key.scheme, form.key, form.account);
      } else if (form.account.trim()) return { error: `Type the ${service.key.label} too: the two are saved as one.` };
    } else if (form.headers.trim()) {
      const headers = pairs(form.headers, ":");
      if (!headers.ok) return { error: headers.error };
      value.secrets = headers.pairs;
    }
    if (!value.secrets && !stays(form, from).secrets) return { error: service?.key ? `${service.key.label} is missing.` : "Give at least one header." };
  }
  if (form.auth === "oauth") {
    const clientId = form.clientId.trim();
    if (service?.ownApp && !clientId) return { error: "The Client ID of your app is missing." };
    value.clientId = clientId || null;
    value.scopes = form.scopes.trim() || null;
    if (form.clientSecret.trim()) value.clientSecret = form.clientSecret.trim();
  }
  const problem = connectionProblem(value.auth === "key" && !value.secrets ? { ...value, auth: "none" } : value);
  return problem ? { error: problem } : { value };
}

/** Set what a group of tools may do. When it is lowered, no tool of its own stays above it. */
export function withLevel(at: CrewConnection, group: "read" | "change", level: ConnectionLevel, tools: readonly ConnectionTool[]): CrewConnection {
  const rank = (l: ConnectionLevel) => CONNECTION_LEVELS.indexOf(l);
  const next = { ...at, [group]: level };
  if (rank(level) >= rank(at[group])) return next;
  const other = new Set(tools.filter((t) => t.reads !== (group === "read")).map((t) => t.name));
  return { ...next, tools: Object.fromEntries(Object.entries(at.tools).filter(([name, own]) => other.has(name) || rank(own) <= rank(level))) };
}

export interface ConnectionSays {
  text: string;
  tone: "ready" | "waits" | "wrong";
}

/** How a connection is doing, in a word or two. */
export function connectionSays(c: Connection): ConnectionSays {
  if (c.state === "ready") return { text: `${c.tools.length} tool${c.tools.length === 1 ? "" : "s"}`, tone: "ready" };
  if (c.state === "sign-in") return { text: "Not signed in", tone: "waits" };
  if (c.state === "failed") return { text: "Not connected", tone: "wrong" };
  return { text: "Connecting…", tone: "waits" };
}

export const levelsSay = (at: CrewConnection): string => {
  const own = Object.keys(at.tools).length;
  return `Reading: ${CONNECTION_LEVEL_LABEL[at.read].toLowerCase()}, changing: ${CONNECTION_LEVEL_LABEL[at.change].toLowerCase()}${own > 0 ? `, ${own} tool${own === 1 ? "" : "s"} set apart` : ""}`;
};
