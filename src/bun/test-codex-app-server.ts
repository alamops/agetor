/**
 * Test-only helper: plant a fake `codex` binary whose `app-server` subcommand
 * speaks just enough of the newline-delimited JSON-RPC protocol that
 * `discoverCodex` (`src/bun/agent-discovery.ts`) uses — `initialize`,
 * the `initialized` notification, and `model/list` (with `nextCursor`
 * pagination) — answering each request with the request's own `id`, the way
 * the real binary does. Everything else on stdin is ignored. The script stays
 * alive until stdin closes (the prober kills it), so it also models a server
 * that keeps running after answering.
 *
 * Shared by `agent-discovery.test.ts`, `model-discovery.test.ts` and the
 * orchestrator discovered-efforts test so they don't each hand-roll a stub.
 * Not imported by production code.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface FakeCodexModel {
  id: string;
  displayName?: string;
  hidden?: boolean;
  /** Reported as `supportedReasoningEfforts[].reasoningEffort`, in this order. */
  efforts?: string[];
  /** Reported as `defaultReasoningEffort`: the first listed effort when the
   *  key is absent (the original stub behavior), the explicit value (`null`
   *  for "the CLI names no default") when present. */
  defaultEffort?: string | null;
  /** Reported with a `priority` service tier, which is how the CLI says "this model has a Fast lane". */
  fast?: boolean;
}

export interface FakeCodexAppServerOptions {
  /**
   * One entry per `model/list` page. The Nth `model/list` request receives
   * pages[N-1]; every page but the last carries a `nextCursor`. A request past
   * the last page repeats the last page with `nextCursor: null`.
   */
  pages: FakeCodexModel[][];
  /** Answer every `model/list` with a JSON-RPC error instead of a result. */
  error?: boolean;
  /** Directory to write into (a fresh mkdtemp dir by default). */
  dir?: string;
  /** Answer `--version` with this line (e.g. `codex-cli 0.166.0`), so the
   *  stub also passes `checkHarness` and a harness on it reads as installed.
   *  Without it `--version` is an unsupported argument like any other. */
  version?: string;
  /** Serve `model/list` from this file instead of `pages`, read on every
   *  request: it holds one page's JSON (`writeFakeCodexCatalog`), and an
   *  absent file is an empty catalog. Lets a test change what the CLI reports
   *  while a backend keeps running. */
  catalogFile?: string;
}

function toWire(m: FakeCodexModel): Record<string, unknown> {
  return {
    id: m.id,
    model: m.id,
    displayName: m.displayName ?? m.id,
    description: "",
    hidden: m.hidden ?? false,
    isDefault: false,
    defaultReasoningEffort: "defaultEffort" in m ? (m.defaultEffort ?? null) : (m.efforts?.[0] ?? null),
    supportedReasoningEfforts: (m.efforts ?? []).map((e) => ({ reasoningEffort: e, description: "" })),
    ...(m.fast ? { serviceTiers: [{ id: "priority", name: "Fast", description: "Faster responses at a higher rate." }] } : {}),
    upgrade: null,
    upgradeInfo: null,
    availabilityNux: null,
    inputModalities: ["text"],
  };
}

/** Write the one-page catalog a `catalogFile` stub serves (replacing any
 *  earlier one). The stub reads it on its next `model/list` request. */
export function writeFakeCodexCatalog(file: string, models: FakeCodexModel[]): void {
  writeFileSync(file, `${JSON.stringify({ data: models.map(toWire), nextCursor: null })}\n`);
}

/**
 * Write the stub and return its absolute path — point `AGETOR_CODEX_BIN` at it.
 * The JSON payloads are baked into the script as single-quoted shell strings,
 * so a model id/label must not contain a single quote.
 */
/** Windows counterpart: a Node-compatible stdin/stdout JSON-RPC server with a
 *  `.cmd` shim. `coreSpawn` resolves the shim to its JS target (see
 *  windows-command.ts), so the test exercises the same discovery path without
 *  a POSIX shell. */
function plantWindowsFakeCodexAppServer(opts: FakeCodexAppServerOptions, dir: string): string {
  const pages = opts.pages.length > 0 ? opts.pages : [[]];
  const pageBodies = pages.map((models, i) => {
    const last = i === pages.length - 1;
    return { data: models.map(toWire), nextCursor: last ? null : `cursor-${i + 1}` };
  });
  const script = `// fake codex app-server (test stub) — see src/bun/test-codex-app-server.ts
const pages = ${JSON.stringify(pageBodies)};
const catalogFile = ${JSON.stringify(opts.catalogFile ?? null)};
const version = ${JSON.stringify(opts.version ?? null)};
const failList = ${JSON.stringify(opts.error === true)};
if (version !== null && process.argv[2] === "--version") {
  process.stdout.write(version + "\\n");
  process.exit(0);
}
if (process.argv[2] !== "app-server") {
  process.stderr.write("fake codex: unsupported args: " + process.argv.slice(2).join(" ") + "\\n");
  process.exit(2);
}
const fs = require("node:fs");
let page = 0;
let buf = "";
function answer(line) {
  const m = /"id":(\\d+)/.exec(line);
  if (!m) return;
  const id = Number(m[1]);
  if (line.includes('"method":"initialize"')) {
    process.stdout.write(JSON.stringify({ id, result: { userAgent: "fake-codex" } }) + "\\n");
    return;
  }
  if (!line.includes('"method":"model/list"')) return;
  page += 1;
  if (failList) {
    process.stdout.write(JSON.stringify({ id, error: { code: -32600, message: "fake: model/list failed" } }) + "\\n");
    return;
  }
  let result;
  if (catalogFile !== null) {
    try { result = JSON.parse(fs.readFileSync(catalogFile, "utf8")); }
    catch { result = { data: [], nextCursor: null }; }
  } else {
    result = pages[Math.min(page - 1, pages.length - 1)];
  }
  process.stdout.write(JSON.stringify({ id, result }) + "\\n");
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    answer(line);
  }
});
process.stdin.resume();
`;
  const js = path.join(dir, "codex-app-server.js");
  writeFileSync(js, script);
  const shim = path.join(dir, "codex.cmd");
  writeFileSync(
    shim,
    `@echo off\r\n"${process.execPath}" "%~dp0codex-app-server.js" %*\r\n`,
  );
  return shim;
}

export function plantFakeCodexAppServer(opts: FakeCodexAppServerOptions): string {
  const dir = opts.dir ?? mkdtempSync(path.join(tmpdir(), "agetor-fake-codex-appserver-"));
  if (process.platform === "win32") return plantWindowsFakeCodexAppServer(opts, dir);
  const pages = opts.pages.length > 0 ? opts.pages : [[]];
  const pageJson = pages.map((models, i) => {
    const last = i === pages.length - 1;
    const body = JSON.stringify({ data: models.map(toWire), nextCursor: last ? null : `cursor-${i + 1}` });
    if (body.includes("'")) throw new Error("plantFakeCodexAppServer: single quotes are not supported in model payloads");
    return body;
  });
  // The shell script answers requests as they arrive: extract the numeric id,
  // dispatch on the method, printf the response. `n` counts model/list calls
  // to select the page. `$'…'` is avoided for POSIX sh portability.
  const cases = pageJson
    .map((json, i) => `    if [ "$n" -eq ${i + 1} ]; then printf '{"id":%s,"result":%s}\\n' "$id" '${json}'; fi`)
    .join("\n");
  const lastJson = pageJson[pageJson.length - 1]!;
  for (const [name, value] of [["version", opts.version], ["catalogFile", opts.catalogFile]] as const) {
    if (value?.includes("'")) throw new Error(`plantFakeCodexAppServer: single quotes are not supported in ${name}`);
  }
  const version = opts.version === undefined ? "" : `if [ "$1" = "--version" ]; then echo '${opts.version}'; exit 0; fi\n`;
  const fromFile = opts.catalogFile === undefined
    ? null
    : `      if [ -f '${opts.catalogFile}' ]; then body=$(cat '${opts.catalogFile}'); else body='{"data":[],"nextCursor":null}'; fi
      printf '{"id":%s,"result":%s}\\n' "$id" "$body"`;
  const listAnswer = opts.error
    ? `      printf '{"id":%s,"error":{"code":-32600,"message":"fake: model/list failed"}}\\n' "$id"`
    : fromFile ?? `${cases}
      if [ "$n" -gt ${pageJson.length} ]; then printf '{"id":%s,"result":%s}\\n' "$id" '${lastJson}'; fi`;
  const script = `#!/bin/sh
# fake codex app-server (test stub) — see src/bun/test-codex-app-server.ts
${version}if [ "$1" != "app-server" ]; then echo "fake codex: unsupported args: $*" >&2; exit 2; fi
n=0
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([0-9][0-9]*\\).*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*) printf '{"id":%s,"result":{"userAgent":"fake-codex"}}\\n' "$id" ;;
    *'"method":"model/list"'*)
      n=$((n+1))
${listAnswer}
      ;;
  esac
done
`;
  const bin = path.join(dir, "codex");
  writeFileSync(bin, script, { mode: 0o755 });
  return bin;
}
