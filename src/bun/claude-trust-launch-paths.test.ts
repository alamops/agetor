import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// T62 / §7.3: every Claude launch (first run, follow-up, swap, retry, relaunch at boot) passes `ensureClaudeTrust`. The
// guarantee is structural, so this pins the structure: one funnel in the orchestrator that mints the grant, and a host
// launch that refuses to start without one. The runtime behaviour of the card is claude-sdk-driver-{holds,boot}.test.ts (T42) and
// claude-trust.it.test.ts.

const read = (f: string): string => readFileSync(path.join(import.meta.dir, f), "utf8");
const code = (s: string): string => s.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");

describe("no Claude launch without the trust check", () => {
  const orchestrator = code(read("orchestrator.ts"));
  const agents = code(read("agents.ts"));
  const driver = code(read("claude-sdk-driver.ts"));

  test("the orchestrator's launches of any agent go through spawnAgentOrFail, which asks for the grant before spawnAgent for a Claude harness", () => {
    const funnel = orchestrator.slice(orchestrator.indexOf("async function spawnAgentOrFail("));
    const body = funnel.slice(0, funnel.indexOf("\n}\n"));
    expect(body).toMatch(/args\.harness\.kind === "claude-code"[^]*spawnArgs\.trustGrant = await claudeTrustGrantFor\([^]*return \{ agent: await spawnAgent\(spawnArgs\) \}/);
    // the grant is asked for before a fake driver is the only exception
    expect(body).toMatch(/AGETOR_CLAUDE_DRIVER !== "fake"/);
  });

  test("the one other direct spawnAgent call is the relaunch (`relaunchRun`), which is for harnesses that are not Claude", () => {
    const calls = [...orchestrator.matchAll(/\bawait spawnAgent\(/g)];
    expect(calls.length).toBe(2);
    const relaunch = orchestrator.slice(orchestrator.indexOf("async function relaunchRun("));
    expect(relaunch.slice(0, relaunch.indexOf("\n}\n"))).toMatch(/harness\.kind !== kind\) return null/);
    // and Claude can't take that path anyway: its launch asserts the grant
    expect(agents).toMatch(/async function spawnClaudeOnHost\([^]*assertClaudeTrustGrant\(trustGrant/);
  });

  test("spawnClaudeSdk is called only by spawnClaudeOnHost, and refuses to start without a grant before it touches a host", () => {
    expect([...agents.matchAll(/\bspawnClaudeSdk\(/g)].length).toBe(1);
    const start = driver.indexOf("export async function spawnClaudeSdk(");
    const body = driver.slice(start, start + 600);
    expect(body).toMatch(/assertClaudeTrustGrant\(a\.trustGrant/);
  });

  test("the auto-trust setting is gone from the server: nothing reads its key", () => {
    for (const file of ["orchestrator.ts", "server.ts", "agents.ts", "claude-trust.ts"]) {
      expect(code(read(file)), file).not.toMatch(/claude_auto_trust|CLAUDE_AUTO_TRUST|autoTrustDirectories\b.*=/);
    }
  });
});

/**
 * The Claude extensions manager runs `claude` in a task's folder, so it needs to know whether that folder is trusted. It asks
 * `isClaudeTrusted` and nothing else: it reads no trust row, makes no decision, asks for no card and gets no grant.
 * Returns what a source file does beyond that.
 */
function ownTrustDecisions(source: string): string[] {
  const src = code(source);
  const found: string[] = [];
  // `lookupRepoRoots` and `lookupChild` ask git about a folder, and the other three are what it answers; they say nothing about trust.
  const allowed = new Set(["isClaudeTrusted", "lookupRepoRoots", "lookupChild", "isRepository", "RepoLookup", "RepoRoots"]);
  const names = (list: string): string[] => list.split(",").map((n) => n.trim().replace(/^type\s+/, "").split(/\s+as\s+|\s*:\s*/)[0]!.trim()).filter(Boolean);
  let accounted = 0;
  for (const m of src.matchAll(/\{([^{}]*)\}\s*(?:from\s*|=\s*await\s+import\(\s*)["'][^"']*claude-trust\.ts["']/g)) {
    accounted += 1;
    for (const n of names(m[1]!)) if (!allowed.has(n)) found.push(`claude-trust.ts: ${n}`);
  }
  // A namespace import, a re-export of everything or an import that is not taken apart on the spot would hide what is used.
  if ((src.match(/claude-trust\.ts["']/g) ?? []).length !== accounted) found.push("claude-trust.ts: not a list of names");
  for (const m of src.matchAll(/\{([^{}]*)\}\s*from\s*["'][^"']*\/db(?:-async)?\.ts["']/g)) if (names(m[1]!).includes("trust")) found.push("db-async.ts: trust");
  for (const word of [/trusted_repositories/, /["'`]trust\.\w+["'`]/, /\bdb\w*\.trust\b/, /\b(?:decideTrust|ensureClaudeTrust|answerClaudeTrust|resolveTrustKey)\b/, /\b(?:spawnClaudeSdk|launchClaude|spawnClaudeOnHost)\b/]) {
    const hit = word.exec(src);
    if (hit) found.push(hit[0]);
  }
  return found;
}

describe("the Claude extensions manager decides no trust of its own", () => {
  const dir = path.join(import.meta.dir, "claude-ext");
  const files = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));

  test("no file of claude-ext/ takes anything from claude-trust.ts but isClaudeTrusted and the two git lookups, or reads the trust list", () => {
    expect(files).toEqual(expect.arrayContaining(["claude-cli.ts", "config-read.ts"]));
    expect(files.flatMap((f) => ownTrustDecisions(readFileSync(path.join(dir, f), "utf8")).map((w) => `${f}: ${w}`))).toEqual([]);
  });

  test("the scan sees every other way to decide (positive controls)", () => {
    const bad: Array<[string, string]> = [
      ['import { isClaudeTrusted, ensureClaudeTrust } from "../claude-trust.ts";', "claude-trust.ts: ensureClaudeTrust"],
      ['import {\n  isClaudeTrusted,\n  decideTrust as d,\n} from "../claude-trust.ts";', "claude-trust.ts: decideTrust"],
      ['const { resolveTrustKey: k } = await import("../claude-trust.ts");', "claude-trust.ts: resolveTrustKey"],
      ['import * as ct from "../claude-trust.ts";', "claude-trust.ts: not a list of names"],
      ['export * from "../claude-trust.ts";', "claude-trust.ts: not a list of names"],
      ['const ct = await import("../claude-trust.ts");', "claude-trust.ts: not a list of names"],
      ['import { tasks, trust } from "../db-async.ts";', "db-async.ts: trust"],
      ['const rows = await op("trust.missing", [p]);', '"trust.missing"'],
      ["const rows = await db.trust.missing([p]);", "db.trust"],
      ['const q = "SELECT path FROM trusted_repositories";', "trusted_repositories"],
    ];
    for (const [source, want] of bad) expect(ownTrustDecisions(source)).toContain(want);
    expect(ownTrustDecisions('import { isClaudeTrusted } from "../claude-trust.ts";\nconst { lookupChild } = await import("../claude-trust.ts");\nimport { tasks } from "../db-async.ts";')).toEqual([]);
  });

  test("isClaudeTrusted asks about the folders the launch asks about", () => {
    const launch = code(read("orchestrator.ts"));
    const check = code(read("claude-trust.ts"));
    const folders = "repositories: await trustRepositoriesOf(task), workdir: task.workdir }";
    const launchBody = launch.slice(launch.indexOf("async function claudeTrustGrantFor("));
    expect(launchBody.slice(0, launchBody.indexOf("\n}\n"))).toContain(folders);
    expect(launchBody).toMatch(/ensureClaudeTrust\(\{ taskId, runId, repositories: await trustRepositoriesOf\(task\), workdir: task\.workdir \}\)/);
    const checkBody = check.slice(check.indexOf("export async function isClaudeTrusted("));
    expect(checkBody.slice(0, checkBody.indexOf("\n}\n"))).toContain(folders);
    // and it can neither make a grant nor record a path
    expect(checkBody.slice(0, checkBody.indexOf("\n}\n"))).not.toMatch(/mintGrant|trust\.add|setAwaitingTrust/);
  });
});
