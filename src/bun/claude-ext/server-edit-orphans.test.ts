/**
 * A change of a server whose core was killed while its `claude mcp` command ran, and what the next core does with the same server:
 * real cores (`fixtures/claude-ext/edit-core.ts`), a real SIGKILL and a real orphan. The orphan must not change the server after
 * the user's later change was answered, nor after the next start has looked at it. `server-edit-journal.test.ts` has the cases no process is needed for.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readProcIdRetry } from "../host/process-tree.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-ext-orphans-")));
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
/** What was started and may still run when a test fails: the cores by their handle, the orphans by their go file. */
const cores: { kill(signal: NodeJS.Signals): void; exitCode: number | null }[] = [];
const homes: string[] = [];
afterAll(() => {
  for (const c of cores) if (c.exitCode === null) c.kill("SIGKILL");
  for (const home of homes) writeFileSync(path.join(home, "go"), "");
  restoreEnv();
  rmTestRoot(ROOT, path.join(ROOT, "data"));
});

/** `claude mcp add-json|remove` on the account's `.claude.json`. With a `hang-<verb>` file beside it, the first such command takes it, says its pid in `hanging`, and makes its change only once `go` is there. */
const CLAUDE = `#!${process.execPath}
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
const home = process.env.CLAUDE_CONFIG_DIR;
const [, verb, name] = process.argv.slice(2);
const definition = verb === "add-json" ? await Bun.stdin.json() : null;
let hangs = true;
try { renameSync(home + "/hang-" + verb, home + "/taken"); writeFileSync(home + "/hanging", String(process.pid)); } catch { hangs = false; }
while (hangs && existsSync(home) && !existsSync(home + "/go")) await Bun.sleep(10);
const doc = JSON.parse(readFileSync(home + "/.claude.json", "utf8"));
if ((name in doc.mcpServers) === (verb === "add-json")) { console.error("exists, or does not"); process.exit(1); }
if (verb === "add-json") doc.mcpServers[name] = definition; else delete doc.mcpServers[name];
writeFileSync(home + "/.claude.json", JSON.stringify(doc));
console.log("ok");
`;

const url = (which: string) => `https://${which}.example.invalid/mcp`;
let n = 0;

async function until(what: string, check: () => unknown, ms = 20_000): Promise<void> {
  const end = performance.now() + ms;
  while (!(await check())) {
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

function core(home: string, dataDir: string, ...steps: string[]) {
  const proc = Bun.spawn([process.execPath, path.join(import.meta.dir, "..", "fixtures", "claude-ext", "edit-core.ts"), home, ...steps], {
    env: { PATH: process.env.PATH, HOME: path.join(home, "user-home"), CLAUDE_CONFIG_DIR: home, CODEX_HOME: path.join(home, "codex"), AGETOR_DATA_DIR: dataDir, AGETOR_CLAUDE_BIN: path.join(home, "claude"), NODE_ENV: "test" },
    stdout: "pipe", stderr: "inherit",
  });
  cores.push(proc);
  return proc;
}

/** A change of `acme` (`steps`) whose core is killed while its command `verb` hangs; `acme` is stored before, unless `stored` is false. */
async function orphaned(verb: "remove" | "add-json", steps = ["edit", url("first")], stored = true) {
  const home = path.join(ROOT, `account-${(n += 1)}`);
  const dataDir = path.join(ROOT, `data-${n}`);
  for (const dir of [home, dataDir, path.join(home, "user-home")]) mkdirSync(dir, { recursive: true });
  homes.push(home);
  writeFileSync(path.join(home, "claude"), CLAUDE, { mode: 0o755 });
  writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: stored ? { acme: { type: "http", url: url("old") } } : {} }));
  const journal = path.join(dataDir, "claude-ext-server-edits");
  const files = (): string[] => {
    try {
      return readdirSync(journal).filter((f) => f.endsWith(".json"));
    } catch {
      return [];
    }
  };
  type Command = { pid: number; start: string | null; cmd: string | null };
  let orphan!: { pid: number; start: string };
  const runs = async (): Promise<boolean> => {
    const now = await readProcIdRetry(orphan.pid);
    return now === "lookup-failed" || (now !== null && now.start === orphan.start);
  };
  /** Runs a core until its command `hangs` hangs, and kills it there. */
  const killed = async (hangs: string, ...args: string[]): Promise<void> => {
    rmSync(path.join(home, "hanging"), { force: true });
    writeFileSync(path.join(home, `hang-${hangs}`), "");
    const proc = core(home, dataDir, ...args);
    let pid = 0;
    await until(`the ${hangs} to hang`, () => (pid = Number(readdirSync(home).includes("hanging") && readFileSync(path.join(home, "hanging"), "utf8"))) > 0);
    const id = await readProcIdRetry(pid);
    if (id === null || id === "lookup-failed") throw new Error("the command has gone");
    orphan = { pid, start: id.start };
    // Written down whole, as it is a moment after the start. One that is not noted at all is what a test finds then.
    const noted = (): boolean => files().some((f) => (JSON.parse(readFileSync(path.join(journal, f), "utf8")) as { commands: Command[] }).commands.some((c) => c.pid === pid && c.cmd?.includes(` ${hangs} `)));
    await until("the command to be noted", noted, 3_000).catch(() => undefined);
    proc.kill("SIGKILL");
    await proc.exited;
    expect(await runs()).toBe(true);
  };
  await killed(verb, ...steps);
  return {
    journal,
    files,
    killed,
    stored: (): Record<string, { url: string }> => JSON.parse(readFileSync(path.join(home, ".claude.json"), "utf8")).mcpServers,
    next: async (...steps: string[]): Promise<unknown> => {
      const proc = core(home, dataDir, ...steps);
      const said = JSON.parse(await new Response(proc.stdout).text());
      await proc.exited;
      return said;
    },
    /** Whatever of the first core's command still runs makes its change now, and ends. */
    land: async (): Promise<void> => {
      writeFileSync(path.join(home, "go"), "");
      await until("the orphan to end", async () => !(await runs()));
    },
  };
}

// The stand-in for `claude` is a script with a `#!` line.
describe.skipIf(process.platform === "win32")("a command of a change whose core was killed", () => {
  test("its remove: the same edit made again in the next core is not taken away by it", async () => {
    const t = await orphaned("remove");
    expect(await t.next("recover", "edit", url("second"))).toMatchObject({ ok: true });
    expect(t.stored()).toEqual({ acme: { type: "http", url: url("second") } } as never);
    await t.land();
    expect(t.stored()).toEqual({ acme: { type: "http", url: url("second") } } as never);
    expect(t.files()).toEqual([]);
  }, 60_000);

  test("its add: a server removed in the next core does not come back by it", async () => {
    const t = await orphaned("add-json");
    expect(t.stored()).toEqual({});
    expect(await t.next("recover", "remove")).toMatchObject({ ok: true });
    await t.land();
    expect(t.stored()).toEqual({});
    expect(t.files()).toEqual([]);
  }, 60_000);

  test("its add: an edit in the next core finds the server gone and is refused, and the old entry stays for the next start", async () => {
    const t = await orphaned("add-json");
    expect(await t.next("edit", url("second"))).toMatchObject({ failed: expect.stringContaining("no server") });
    // Nothing was decided, so the old entry's file is still there for the next start.
    expect(t.files()).toHaveLength(1);
    await t.land();
    expect(t.stored()).toEqual({});
  }, 60_000);

  const http = (which: string) => ({ acme: { type: "http", url: url(which) } }) as never;

  test("a Remove's own remove: an edit in the next core is not taken away by it", async () => {
    const t = await orphaned("remove", ["remove"]);
    expect(await t.next("recover", "edit", url("second"))).toMatchObject({ ok: true });
    await t.land();
    expect(t.stored()).toEqual(http("second"));
    expect(t.files()).toEqual([]);
  }, 60_000);

  test("a Remove's own remove, and only a start after it: the command is ended, its trace goes, and nothing is put back", async () => {
    const t = await orphaned("remove", ["remove"]);
    const trace = readFileSync(path.join(t.journal, t.files()[0] ?? "no trace"), "utf8");
    expect(JSON.parse(trace)).toMatchObject({ old: null });
    expect(trace).not.toContain("example.invalid");
    await t.next("recover");
    await t.land();
    // Ended before it had made its change: the server is as it was, not removed behind the user's back later.
    expect([t.stored(), t.files()]).toEqual([http("old"), []]);
  }, 60_000);

  test("an Add's own add: a Remove or an Add of the name in the next core is not undone by it", async () => {
    const removed = await orphaned("add-json", ["add", url("first")], false);
    expect(await removed.next("recover", "remove")).toMatchObject({ failed: expect.stringContaining("no server") });
    await removed.land();
    expect([removed.stored(), removed.files()]).toEqual([{}, []]);
    const added = await orphaned("add-json", ["add", url("first")], false);
    expect(await added.next("add", url("second"))).toMatchObject({ ok: true, added: ["acme"] });
    await added.land();
    expect([added.stored(), added.files()]).toEqual([http("second"), []]);
  }, 60_000);

  test("the add of a start that was putting an entry back: a Remove in the core after it is not undone by it", async () => {
    const t = await orphaned("add-json");
    await t.killed("add-json", "recover");
    expect(await t.next("remove")).toMatchObject({ ok: true });
    await t.land();
    expect([t.stored(), t.files()]).toEqual([{}, []]);
  }, 60_000);
});
