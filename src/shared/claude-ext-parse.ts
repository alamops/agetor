/**
 * What the Claude extensions manager reads from the user's own typing: a slash command, a pasted `claude mcp add` line and
 * pasted JSON. Pure, and the same in the webview (the confirmation), the CLI and the core (the change itself).
 *
 * An error names the part that was not understood. It never repeats an option's value, which may be a secret.
 */

import type { ExtConfigScope, ManagerSlashTarget, McpRemoteDefinition, McpServerDefinition, McpStdioDefinition } from "./claude-ext.ts";

/* ── Slash commands ─────────────────────────────────────────────────────── */

/**
 * The manager tab a typed message opens, or `null` when the message goes to Claude as it is. Only a message that is nothing but
 * the command counts: one line, with spaces around it ignored.
 */
export function managerSlashTarget(text: string): ManagerSlashTarget | null {
  const line = text.trim();
  if (/[\r\n\u2028\u2029]/.test(line)) return null;
  const m = /^(\/[a-z-]+)(?:\s+(.*))?$/.exec(line);
  if (!m) return null;
  const rest = m[2] ?? "";
  switch (m[1]) {
    case "/mcp": {
      // The name is the rest of the line: a connector's has spaces ("claude.ai Example").
      const sub = /^(reconnect|enable|disable)\s+(.+)$/.exec(rest);
      return sub ? { tab: "servers", focus: sub[2]!, intent: sub[1] as "reconnect" | "enable" | "disable" } : { tab: "servers" };
    }
    case "/plugin":
    case "/plugins": {
      const words = rest.split(/\s+/);
      if (words[0] === "install") {
        // The scope is chosen in the confirmation, so `--scope project` is left out.
        const plugin = words.find((w, i) => i > 0 && !w.startsWith("-") && words[i - 1] !== "--scope" && words[i - 1] !== "-s");
        if (plugin) return { tab: "plugins", intent: "install", argument: plugin };
      }
      const add = /^marketplace\s+add\s+(.+)$/.exec(rest);
      if (add) return { tab: "plugins", intent: "marketplace-add", argument: add[1]! };
      const other = /^(?:enable|disable|update|uninstall)\s+(\S+)$/.exec(rest);
      return other ? { tab: "plugins", focus: other[1]! } : { tab: "plugins" };
    }
    case "/skills":
      return { tab: "skills" };
    case "/permissions":
    case "/allowed-tools":
      return { tab: "permissions" };
    case "/hooks":
      return { tab: "hooks" };
    case "/status":
      return { tab: "account" };
    case "/login":
      return { tab: "account", intent: "login" };
    case "/reload-plugins":
      return { tab: "plugins", intent: "reload" };
    default:
      return null;
  }
}

/* ── Server names ───────────────────────────────────────────────────────── */

/**
 * A name `claude mcp add-json` accepts for a new server: letters, digits, `-` and `_`. One that starts with `-` is refused too:
 * the name travels as an argument, where it would be read as an option. So are the names a JavaScript object has of its own.
 */
export function isValidMcpServerName(name: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(name) && !["__proto__", "constructor", "prototype"].includes(name);
}

const NAME_RULE = "Names can only contain letters, digits, hyphens and underscores, and cannot start with a hyphen or be a reserved word.";

/* ── `claude mcp add …` ─────────────────────────────────────────────────── */

export type McpAddLine =
  | {
      ok: true;
      kind: "server";
      name: string;
      definition: McpServerDefinition;
      /** Absent when the line does not say. */
      scope?: ExtConfigScope;
      /** The line has `--client-secret`: the secret itself is asked for, never read from the line. */
      needsClientSecret: boolean;
    }
  /** `--web`: the server is added to claude.ai, not to Claude's configuration. */
  | { ok: true; kind: "connector"; name: string; url: string }
  | { ok: false; error: string };

type Failure = { ok: false; error: string };
const fail = (error: string): Failure => ({ ok: false, error });

/** Splits a line the way a POSIX shell would, and refuses what only a running shell can do. */
function shellWords(line: string): { ok: true; words: string[] } | Failure {
  const words: string[] = [];
  let word: string | null = null;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
      continue;
    }
    if (c === "\\") {
      const next = line[i + 1];
      if (next === undefined) return fail("The line ends with a backslash.");
      i += 1;
      if (next === "\r" && line[i + 1] === "\n") i += 1;
      if (next === "\n" || next === "\r") continue;
      word = (word ?? "") + (quote === '"' && !'"\\$`'.includes(next) ? `\\${next}` : next);
      continue;
    }
    if (c === "`" || (c === "$" && /[A-Za-z_{(0-9]/.test(line[i + 1] ?? ""))) {
      const what = c === "`" ? "`" : /^\$(?:[A-Za-z_]\w*|\{\w*\}?|\(|\d)/.exec(line.slice(i))?.[0] ?? "$";
      return fail(`A shell would fill in ${what}. Put the value itself there, or put the text in single quotes to keep it as it is.`);
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else word += c;
      continue;
    }
    if (c === "~" && word === null && /^(?:[\\/\s]|$)/.test(line.slice(i + 1, i + 2))) {
      return fail("A shell would fill in ~. Put the full path of your home folder there.");
    }
    if (c === "'" || c === '"') {
      quote = c;
      word ??= "";
    } else if (c === "\n" || c === "\r") {
      return fail("Paste one command. Two lines were found.");
    } else if (/\s/.test(c)) {
      if (word !== null) words.push(word);
      word = null;
    } else if (";|&<>()".includes(c)) {
      return fail(`"${c}" needs a shell. Paste only the "claude mcp add" command, or put the text in quotes.`);
    } else {
      word = (word ?? "") + c;
    }
  }
  if (quote !== null) return fail(`A ${quote === "'" ? "single" : "double"} quote is not closed.`);
  if (word !== null) words.push(word);
  return { ok: true, words };
}

const SCOPES: ReadonlySet<string> = new Set<ExtConfigScope>(["user", "local", "project"]);
const TRANSPORTS: ReadonlySet<string> = new Set(["stdio", "http", "sse"]);

/** Every option of `claude mcp add` this build can carry out, by any of its spellings. */
const OPTIONS: Readonly<Record<string, { name: string; takesValue: boolean }>> = {
  "-s": { name: "--scope", takesValue: true },
  "--scope": { name: "--scope", takesValue: true },
  "-t": { name: "--transport", takesValue: true },
  "--transport": { name: "--transport", takesValue: true },
  "-e": { name: "--env", takesValue: true },
  "--env": { name: "--env", takesValue: true },
  "-H": { name: "--header", takesValue: true },
  "--header": { name: "--header", takesValue: true },
  "--client-id": { name: "--client-id", takesValue: true },
  "--callback-port": { name: "--callback-port", takesValue: true },
  "--client-secret": { name: "--client-secret", takesValue: false },
  "--web": { name: "--web", takesValue: false },
};

const ENV_RE = /^([A-Za-z_]\w*)=([\s\S]*)$/;
/** `Name: value`; the name's characters are HTTP's, and `https://…` is not a header. */
const HEADER_RE = /^([A-Za-z0-9!#$%&'*+.^_|~-]+)\s*:(?!\/\/)\s*([\s\S]*)$/;

const isHttpUrl = (s: string): boolean => /^https?:\/\/[^\s/]/i.test(s);

/** A pasted `claude mcp add …` line. `claude` is never run to read it. */
export function parseClaudeMcpAddLine(line: string): McpAddLine {
  const split = shellWords(line.trim());
  if (!split.ok) return split;
  const words = split.words;
  // A line copied from a document often starts with its prompt sign.
  if (words[0] === "$" || words[0] === "%") words.shift();
  const program = words[0] ?? "";
  if (!/^(?:.*[\\/])?claude(?:\.exe|\.cmd)?$/.test(program) || words[1] !== "mcp" || words[2] !== "add") {
    const got = program === "claude" ? words.slice(0, 3).join(" ") : "";
    return fail(words[1] === "mcp" && words[2] === "add-json"
      ? 'This is a "claude mcp add-json" line. Paste its JSON instead.'
      : `Expected a line that starts with "claude mcp add"${got ? `, not "${got}"` : ""}.`);
  }

  const positionals: string[] = [];
  const env: [string, string][] = [];
  const headers: [string, string][] = [];
  const used = new Set<string>();
  const single: Record<string, string> = {};

  const takeEnv = (v: string): Failure | null => {
    const m = ENV_RE.exec(v);
    if (!m) return fail("-e needs NAME=value.");
    env.push([m[1]!, m[2]!]);
    return null;
  };
  const takeHeader = (v: string): Failure | null => {
    const m = HEADER_RE.exec(v);
    if (!m) return fail('-H needs "Name: value".');
    // `-H X-Key: abc` without quotes: say so here, or the next part, the value, would be named as unexpected.
    if (m[2] === "") return fail(`The header ${m[1]} has no value. Put the whole header in quotes: -H "${m[1]}: …".`);
    headers.push([m[1]!, m[2]!.trimEnd()]);
    return null;
  };

  let i = 3;
  for (; i < words.length; i += 1) {
    const w = words[i]!;
    if (w === "--") {
      positionals.push(...words.slice(i + 1));
      break;
    }
    if (!w.startsWith("-") || w === "-") {
      positionals.push(w);
      continue;
    }
    // `--scope=user` and `-suser` are one word.
    const long = /^(--[^=]+)=([\s\S]*)$/.exec(w);
    const short = /^(-[A-Za-z])([\s\S]+)$/.exec(w);
    const flag = long ? long[1]! : short && !w.startsWith("--") ? short[1]! : w;
    const attached = long ? long[2]! : short && !w.startsWith("--") ? short[2]! : undefined;
    const option = Object.hasOwn(OPTIONS, flag) ? OPTIONS[flag]! : undefined;
    if (!option) return fail(`Unknown option ${flag}. Put "--" before the server's own command and its options.`);
    used.add(option.name);
    if (!option.takesValue) {
      if (attached !== undefined) return fail(`${flag} takes no value.`);
      continue;
    }
    let value = attached;
    if (value === undefined) {
      i += 1;
      value = words[i];
      if (value === undefined || value === "--") return fail(`${flag} needs a value.`);
    }
    if (option.name === "--env" || option.name === "--header") {
      const take = option.name === "--env" ? takeEnv : takeHeader;
      const form = option.name === "--env" ? ENV_RE : HEADER_RE;
      const bad = take(value);
      if (bad) return bad;
      // Both take several values. Claude would take every word up to the next option, the server's name too.
      while (words[i + 1] !== undefined && !words[i + 1]!.startsWith("-") && form.test(words[i + 1]!)) {
        i += 1;
        const badNext = take(words[i]!);
        if (badNext) return badNext;
      }
    } else {
      if (single[option.name] !== undefined) return fail(`${option.name} is given twice.`);
      single[option.name] = value;
    }
  }

  const [name, target, ...args] = positionals;
  if (name === undefined) return fail("The server's name is missing.");
  if (!isValidMcpServerName(name)) return fail(`"${name}" is not a valid server name. ${NAME_RULE}`);

  const scope = single["--scope"];
  if (scope !== undefined && !SCOPES.has(scope)) return fail(`Unknown scope "${scope}". Use user, local or project.`);
  const transport = single["--transport"];
  if (transport !== undefined && !TRANSPORTS.has(transport)) return fail(`Unknown transport "${transport}". Use stdio, http or sse.`);

  if (used.has("--web")) {
    const other = [...used].find((o) => o !== "--web" && !(o === "--transport" && transport === "http"));
    if (other) return fail(`${other} cannot be used with --web.`);
    if (target === undefined || !isHttpUrl(target)) return fail("--web needs the server's http or https address after its name.");
    if (args.length > 0) return fail(`Unexpected "${args[0]}" after the address.`);
    return { ok: true, kind: "connector", name, url: target };
  }

  const common = { ok: true, kind: "server", name, ...(scope ? { scope: scope as ExtConfigScope } : {}) } as const;

  if (transport === "http" || transport === "sse") {
    if (used.has("--env")) return fail(`-e works only with a command, not with --transport ${transport}.`);
    if (target === undefined) return fail("The server's address is missing.");
    if (!isHttpUrl(target) && !target.includes("${")) return fail("The server's address must start with http:// or https://.");
    if (args.length > 0) return fail(`Unexpected "${args[0]}" after the address.`);
    const port = single["--callback-port"];
    if (port !== undefined && !(/^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) {
      return fail("--callback-port must be a whole number from 1 to 65535.");
    }
    const clientId = single["--client-id"];
    const oauth = { ...(clientId !== undefined ? { clientId } : {}), ...(port !== undefined ? { callbackPort: Number(port) } : {}) };
    const definition: McpRemoteDefinition = {
      type: transport,
      url: target,
      ...(headers.length > 0 ? { headers: Object.fromEntries(headers) } : {}),
      ...(Object.keys(oauth).length > 0 ? { oauth } : {}),
    };
    return { ...common, definition, needsClientSecret: used.has("--client-secret") };
  }

  for (const o of ["--header", "--client-id", "--client-secret", "--callback-port"]) {
    if (used.has(o)) return fail(`${o} works only with --transport http or sse.`);
  }
  if (target === undefined) return fail("The command that starts the server is missing.");
  if (isHttpUrl(target)) return fail("This is an address, not a command. Add --transport http (or sse).");
  const definition: McpStdioDefinition = {
    type: "stdio",
    command: target,
    ...(args.length > 0 ? { args } : {}),
    ...(env.length > 0 ? { env: Object.fromEntries(env) } : {}),
  };
  return { ...common, definition, needsClientSecret: false };
}

/* ── Pasted JSON ────────────────────────────────────────────────────────── */

export type McpJsonPaste =
  /** At least one server. `name` is null for a single definition, which carries none: the user is asked. */
  | { ok: true; servers: { name: string | null; definition: McpServerDefinition }[] }
  | { ok: false; error: string };

const REMOTE_TYPES: ReadonlySet<string> = new Set<McpRemoteDefinition["type"]>(["http", "streamable-http", "sse", "ws"]);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function isStringMap(v: unknown): boolean {
  return isObject(v) && Object.values(v).every((x) => typeof x === "string");
}

/** The definition when Claude would take it, else what is wrong with it. Keys it does not know are kept. */
function readDefinition(v: unknown, label: string): { ok: true; definition: McpServerDefinition } | Failure {
  if (!isObject(v)) return fail(`${label} is not an object.`);
  const { type, command, url } = v;
  if (type !== undefined && type !== "stdio" && !(typeof type === "string" && REMOTE_TYPES.has(type))) {
    return fail(`${label} has an unknown "type". Use "stdio", "http", "streamable-http", "sse" or "ws".`);
  }
  // Claude refuses an address with no type; other tools leave it out and mean http.
  const remote = type === undefined ? command === undefined && url !== undefined : type !== "stdio";
  if (remote) {
    if (typeof url !== "string" || url.trim() === "") return fail(`${label} needs a "url".`);
    if (v.headers !== undefined && !isStringMap(v.headers)) return fail(`"headers" of ${label} must be an object of texts.`);
    return { ok: true, definition: { ...v, type: (type ?? "http") as McpRemoteDefinition["type"], url } };
  }
  if (typeof command !== "string" || command.trim() === "") return fail(`${label} needs a "command" or a "url".`);
  if (v.args !== undefined && !(Array.isArray(v.args) && v.args.every((a) => typeof a === "string"))) {
    return fail(`"args" of ${label} must be a list of texts.`);
  }
  if (v.env !== undefined && !isStringMap(v.env)) return fail(`"env" of ${label} must be an object of texts.`);
  return { ok: true, definition: { ...v, command } as McpStdioDefinition };
}

/** Pasted JSON: one definition, `{"name": {…}}` with one or more servers, or a whole `{"mcpServers": {…}}`. */
export function parseMcpJsonPaste(text: string): McpJsonPaste {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // The engine's own message can quote the text, secrets included.
    return fail("This is not valid JSON. Check its quotes, commas and braces.");
  }
  if (!isObject(value)) return fail("Paste a JSON object.");

  const whole = value.mcpServers;
  // `command`, `url` and `type` with a text are a definition's own; with an object they are servers that happen to be called that.
  if (whole === undefined && ["command", "url", "type"].some((k) => typeof value[k] === "string")) {
    const one = readDefinition(value, "The server");
    return one.ok ? { ok: true, servers: [{ name: null, definition: one.definition }] } : one;
  }

  if (whole !== undefined && !isObject(whole)) return fail('"mcpServers" is not an object.');
  const servers: { name: string | null; definition: McpServerDefinition }[] = [];
  for (const [name, entry] of Object.entries(isObject(whole) ? whole : value)) {
    if (!isValidMcpServerName(name)) return fail(`"${name}" is not a valid server name. ${NAME_RULE}`);
    const read = readDefinition(entry, `"${name}"`);
    if (!read.ok) return read;
    servers.push({ name, definition: read.definition });
  }
  if (servers.length === 0) return fail("There is no server in this JSON.");
  return { ok: true, servers };
}
