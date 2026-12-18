import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

// Static guard for "a process id read from a file is signalled only through `endVerified`" (CLAUDE.md, agent hosts;
// docs/architecture/security.md). `host/host-static.test.ts` pins it for `src/bun/host/`; this one covers all of
// `src/bun`: no production file calls `process.kill` with a signal (anything but the liveness probe `process.kill(pid, 0)`),
// except the sites below, each of which signals a process this process started and still holds, never a pid from a file.
//
//   host/process-tree.ts           `endVerified`'s own signals (a verified snapshot), `killOwnChild`/`signalOwnGroup` (own children)
//   core-spawn.ts                  `withGitProcessGroup` signals the process group of the AgetorGit helper this process spawned
//   opencode-server.ts             `signal()`, used for the direct test host's own live child only
//   usage/antigravity-usage.ts     the process group of the `agy` child it spawned detached, ended when its budget runs out

const ROOT = path.resolve(import.meta.dir, "..", "..");
const SCAN_DIR = "src/bun";

/** File -> how many signalling `process.kill(` calls it may hold. A new site needs a line here and a reason above. */
const ALLOWED_SIGNALS: Readonly<Record<string, number>> = {
  "src/bun/host/process-tree.ts": 4, // three `process.kill(` (the table's signal, killOwnChild's group, signalOwnGroup) and the Windows `taskkill`
  "src/bun/core-spawn.ts": 1, // withGitProcessGroup's `process.kill(-proc.pid, ...)` on this process's own spawned helper
  "src/bun/opencode-server.ts": 1,
  "src/bun/usage/antigravity-usage.ts": 1,
};

function isTestSupport(rel: string): boolean {
  const name = path.basename(rel);
  return (
    name.endsWith(".test.ts") ||
    name.endsWith("-test-util.ts") ||
    name === "test-table.ts" ||
    rel.startsWith("src/bun/fixtures/")
  );
}

function listTs(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(path.join(ROOT, dir))) {
    if (name === "node_modules") continue;
    const rel = `${dir}/${name}`;
    if (statSync(path.join(ROOT, rel)).isDirectory()) listTs(rel, out);
    else if (rel.endsWith(".ts")) out.push(rel);
  }
  return out;
}

/** The source without whole-line comments (a comment may quote `process.kill(pid, 0)`). */
function code(text: string): string {
  return text
    .split(/\r?\n/)
    .map((l) => {
      const t = l.trim();
      if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return "";
      return l.replace(/\s\/\/[^"'`\n]*$/, ""); // a trailing comment
    })
    .join("\n");
}

/** The text of the argument list that opens at `open` (the index of its `(`), or null when it never closes. */
function argsAt(src: string, open: number): string | null {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return src.slice(open + 1, i);
  }
  return null;
}

/** The last argument at nesting depth 0, trimmed; null when the call has a single argument. */
function lastTopLevelArg(args: string): string | null {
  let depth = 0;
  let lastComma = -1;
  for (let i = 0; i < args.length; i++) {
    const ch = args[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0) lastComma = i;
  }
  return lastComma < 0 ? null : args.slice(lastComma + 1).trim();
}

/**
 * Every place the source could signal a process: `process.kill(x, sig)` with any signal but `0`, a call with no signal
 * (which is SIGTERM), `process["kill"]`, a destructured or aliased `process.kill`, and `taskkill`.
 * Exported for the guard's own rules below.
 */
export function signalSites(text: string): string[] {
  const src = code(text);
  const out: string[] = [];
  for (const m of src.matchAll(/\bprocess\s*\.\s*kill\s*\(/g)) {
    const args = argsAt(src, m.index! + m[0].length - 1);
    const sig = args === null ? null : lastTopLevelArg(args);
    if (sig === "0") continue; // the liveness probe sends nothing
    out.push(`process.kill(${(args ?? "").trim().slice(0, 60)})`);
  }
  for (const m of src.matchAll(/\bprocess\s*\[\s*["'`]kill["'`]\s*\]/g)) out.push(m[0]);
  // `const { kill } = process`, `const k = process.kill`, `.bind(`: a reference that is not a call
  for (const m of src.matchAll(/\bprocess\s*\.\s*kill\b(?!\s*\()/g)) out.push(`reference ${m[0]}`);
  for (const m of src.matchAll(/\{[^}]*\bkill\b[^}]*\}\s*=\s*process\b/g)) out.push(`destructured ${m[0].slice(0, 40)}`);
  for (const m of src.matchAll(/taskkill/gi)) out.push(`taskkill at ${m.index}`);
  return out;
}

describe("a pid is signalled only where it is verified or owned (all of src/bun)", () => {
  const files = listTs(SCAN_DIR).filter((f) => !isTestSupport(f));
  const found = new Map<string, string[]>();
  for (const rel of files) {
    const sites = signalSites(readFileSync(path.join(ROOT, rel), "utf8"));
    if (sites.length > 0) found.set(rel, sites);
  }

  test("the scan sees the production tree, including the allow-listed files (a vacuous pass is a failure)", () => {
    expect(files.length).toBeGreaterThan(200);
    for (const f of Object.keys(ALLOWED_SIGNALS)) expect(files).toContain(f);
    expect(files.some((f) => f.endsWith(".test.ts"))).toBe(false);
  });

  test("no production file signals a process except the allow-listed sites, and none has more than allowed", () => {
    const counts: Record<string, number> = {};
    for (const [rel, sites] of found) counts[rel] = sites.length;
    // process-tree.ts also names `taskkill` (its Windows table); the allow-list counts every site, whatever its kind
    expect(Object.keys(counts).sort()).toEqual(Object.keys(ALLOWED_SIGNALS).sort());
    for (const [rel, n] of Object.entries(counts)) {
      expect(n, `${rel} holds ${n} signalling sites: ${JSON.stringify(found.get(rel))}`).toBeLessThanOrEqual(
        ALLOWED_SIGNALS[rel]!,
      );
    }
  });

  test("opencode-server.ts signals only the live child of the direct test host that this process spawned", () => {
    const src = code(readFileSync(path.join(ROOT, "src/bun/opencode-server.ts"), "utf8"));
    const calls = [...src.matchAll(/(?<![\w.])signal\(([^)]*)\)/g)].map((m) => m[1]!.trim());
    const uses = calls.filter((a) => !/^pid: number, sig: NodeJS\.Signals$/.test(a)); // the definition is not a use
    expect(uses.length).toBeGreaterThan(0);
    for (const a of uses) expect(a).toMatch(/^pid, "SIG(TERM|KILL)"$/);
    // every such call runs over `auth`, which is built from a handle in `directProcs` (this process's own spawn) and nothing else
    expect(src.match(/for \(const pid of auth\)[^\n]*signal\(/g)?.length).toBe(uses.length);
    expect(src).toMatch(/const child = t\.hostPid === undefined \? undefined : directProcs\.get\(t\.hostPid\);/);
    expect(src).toMatch(/const auth = !child \|\| child\.exitCode !== null \|\| child\.pid === process\.pid \? \[\] : \[child\.pid\];/);
  });
});

describe("the guard's own rules", () => {
  test("a signalling call is found, a liveness probe is not", () => {
    expect(signalSites("process.kill(pid, 0);")).toEqual([]);
    expect(signalSites("try { process.kill(state.pid, 0); } catch {}")).toEqual([]);
    expect(signalSites("process.kill(pid);")).toHaveLength(1);
    expect(signalSites('process.kill(sup.pid, "SIGKILL");')).toHaveLength(1);
    expect(signalSites("process.kill(-leader, signal)")).toHaveLength(1);
    expect(signalSites("process.kill(pids.at(0)!, sig)")).toHaveLength(1);
  });

  test("an indirect spelling is found", () => {
    expect(signalSites('process["kill"](pid, "SIGTERM")')).toHaveLength(1);
    expect(signalSites("const k = process.kill; k(pid, 9)")).toHaveLength(1);
    expect(signalSites("const { kill } = process; kill(pid)")).toHaveLength(1);
    expect(signalSites('await run(["taskkill", "/PID", String(pid)])')).toHaveLength(1);
  });

  test("a comment that quotes a call is not a site", () => {
    expect(signalSites("// process.kill(pid, 'SIGKILL') is what we used to do\n * process.kill(pid)")).toEqual([]);
  });
});
