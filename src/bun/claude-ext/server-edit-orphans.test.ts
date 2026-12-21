/**
 * A change of a server whose core was killed while its `claude mcp` command ran, and what the next core does with the same server:
 * real cores (`fixtures/claude-ext/edit-core.ts`), a real SIGKILL and a real orphan. The orphan must not change the server after
 * the user's later change was answered, nor after the next start has looked at it. And of two accounts in one folder, what the killed
 * edit of one left is the folder's (R6-S4, R7-S1). `server-edit-journal.test.ts` has the cases no process is needed for.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ServerRow } from "../../shared/claude-ext.ts";
import { readProcIdRetry } from "../host/process-tree.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-ext-orphans-")));
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
/** What was started and may still run when a test fails: the cores by their handle, the orphans by their go file. */
const cores: { kill(signal: NodeJS.Signals): void; exitCode: number | null; exited: Promise<unknown> }[] = [];
const homes: string[] = [];
const orphans: { pid: number; start: string }[] = [];
const alive = async (of: { pid: number; start: string }): Promise<boolean> => {
  const now = await readProcIdRetry(of.pid);
  return now === "lookup-failed" || (now !== null && now.start === of.start);
};
afterAll(async () => {
  for (const c of cores) if (c.exitCode === null) c.kill("SIGKILL");
  await Promise.all(cores.map((c) => c.exited));
  for (const home of homes) writeFileSync(path.join(home, "go"), "");
  // An orphan told to go writes into its folder once more: the folder is removed after that, not under it.
  for (const o of orphans) await until("an orphan to end", async () => !(await alive(o)), 10_000).catch((e: unknown) => console.warn(String(e)));
  restoreEnv();
  rmTestRoot(ROOT, path.join(ROOT, "data"));
}, 60_000);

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

/** A core (`fixtures/claude-ext/edit-core.ts`) that does `steps`; `env` may give it other accounts (`EDIT_CORE_ACCOUNTS`, `EDIT_CORE_AS`). */
function core(home: string, dataDir: string, steps: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, path.join(import.meta.dir, "..", "fixtures", "claude-ext", "edit-core.ts"), home, ...steps], {
    env: { PATH: process.env.PATH, HOME: path.join(home, "user-home"), CLAUDE_CONFIG_DIR: home, CODEX_HOME: path.join(home, "codex"), AGETOR_DATA_DIR: dataDir, AGETOR_CLAUDE_BIN: path.join(home, "claude"), NODE_ENV: "test", ...env },
    stdout: "pipe", stderr: "inherit",
  });
  cores.push(proc);
  return proc;
}

/** A Claude account of a core (`EDIT_CORE_ACCOUNTS`). `home`: the folder it keeps its servers in. */
interface Account {
  id: string;
  label: string;
  home: string;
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
  const runs = (): Promise<boolean> => alive(orphan);
  /** Runs a core until its command `hangs` hangs, and kills it there. */
  const killed = async (hangs: string, ...args: string[]): Promise<void> => {
    rmSync(path.join(home, "hanging"), { force: true });
    writeFileSync(path.join(home, `hang-${hangs}`), "");
    const proc = core(home, dataDir, args);
    let pid = 0;
    await until(`the ${hangs} to hang`, () => (pid = Number(readdirSync(home).includes("hanging") && readFileSync(path.join(home, "hanging"), "utf8"))) > 0);
    const id = await readProcIdRetry(pid);
    if (id === null || id === "lookup-failed") throw new Error("the command has gone");
    orphan = { pid, start: id.start };
    orphans.push(orphan);
    // Written down whole, as it is a moment after the start. One that is not noted at all is what a test finds then.
    const noted = (): boolean => files().some((f) => (JSON.parse(readFileSync(path.join(journal, f), "utf8")) as { commands: Command[] }).commands.some((c) => c.pid === pid && c.cmd?.includes(` ${hangs} `)));
    await until("the command to be noted", noted, 3_000).catch(() => undefined);
    proc.kill("SIGKILL");
    await proc.exited;
    expect(await runs()).toBe(true);
  };
  await killed(verb, ...steps);
  const answer = async (steps: string[], env?: Record<string, string>): Promise<unknown> => {
    const proc = core(home, dataDir, steps, env);
    const said = JSON.parse(await new Response(proc.stdout).text());
    await proc.exited;
    return said;
  };
  return {
    home,
    journal,
    files,
    killed,
    stored: (): Record<string, { url: string }> => JSON.parse(readFileSync(path.join(home, ".claude.json"), "utf8")).mcpServers,
    next: (...steps: string[]): Promise<unknown> => answer(steps),
    /** `next` in a core that knows the accounts `known`, all Agetor has then, and acts as `as`. */
    nextAs: (known: readonly Account[], as: string, ...steps: string[]): Promise<unknown> =>
      answer(steps, { EDIT_CORE_ACCOUNTS: JSON.stringify(known), EDIT_CORE_AS: as }),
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

/**
 * R6-S4, R7-S1: two accounts that keep their servers in one folder have one set of them, so the copy an edit of one of them left
 * when its core was killed is the folder's. A ("a") and B ("b") share the folder of the server; C ("c") keeps its servers elsewhere.
 */
describe.skipIf(process.platform === "win32")("an edit of one of two accounts in one folder, whose core was killed", () => {
  /**
   * A's edit of `acme`, killed while its remove hangs. The remove then lands, so no command of the edit can still run, and the
   * name is missing: an entry put back is seen.
   */
  async function crashed() {
    const t = await orphaned("remove");
    await t.land();
    const elsewhere = path.join(ROOT, `elsewhere-${n}`);
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(path.join(elsewhere, ".claude.json"), JSON.stringify({ mcpServers: {} }));
    const A: Account = { id: "a", label: "A", home: t.home };
    const B: Account = { id: "b", label: "B", home: t.home };
    const C: Account = { id: "c", label: "C", home: elsewhere };
    // What the crash left: A's copy of the old entry, of A's folder, with its command noted. A `forget` waits for its look at that
    // command; one that was about to start (`spawning`) it would not wait for.
    expect(t.files()).toHaveLength(1);
    expect(JSON.parse(readFileSync(path.join(t.journal, t.files()[0]!), "utf8"))).toMatchObject({
      harnessId: "a", scope: "user", name: "acme", home: t.home, old: { type: "http", url: url("old") }, spawning: null,
      commands: [{ cmd: expect.stringContaining(" remove ") }],
    });
    expect(t.stored()).toEqual({});
    const acme = async (rows: Promise<unknown>): Promise<ServerRow[]> => (await rows as ServerRow[]).filter((r) => r.name === "acme");
    return { t, A, B, C, acme };
  }

  test("R7-S1: B's window lists A's copy before and after A is removed, which keeps it; B's Remove drops it for good; C's lists nothing of it", async () => {
    const { t, A, B, C, acme } = await crashed();
    // A is still an account: its copy is listed in B's window too (R7-S1a).
    expect(await acme(t.nextAs([A, B, C], "b", "list"))).toMatchObject([{ status: "failed", source: "user", actions: ["remove"] }]);
    // A is removed in a core that knows B and C: the copy is B's servers' too, so it stays (R6-S4).
    expect(await t.nextAs([B, C], "b", "forget", "a")).toEqual({ ok: true });
    expect(t.files()).toHaveLength(1);
    const file = path.join(t.journal, t.files()[0]!);
    const rows = await acme(t.nextAs([B, C], "b", "list"));
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({ status: "failed", source: "user", actions: ["remove"] });
    // B's own servers: its Remove goes through B, not as a stack backup's own entry.
    expect(row.own).toBeUndefined();
    expect(row.error).toContain(`A copy of it is in ${file}. Agetor tries to put it back at a start`);
    // C keeps its servers in another folder: nothing of the copy is in its window, which B's above lists.
    expect(await acme(t.nextAs([B, C], "c", "list"))).toEqual([]);
    expect(t.files()).toHaveLength(1);
    // B's Remove, as its row says, drops the copy; nothing is run, for nothing is stored.
    expect(await t.nextAs([B, C], "b", "remove", ...(row.own === true ? ["own"] : []))).toEqual({ ok: true, waiting: 0, held: false });
    expect(t.files()).toEqual([]);
    // The next start puts nothing back (without the Remove it does: the test below).
    expect(await t.nextAs([B, C], "b", "recover")).toEqual({ ok: true });
    expect([t.stored(), t.files()]).toEqual([{}, []]);
  }, 60_000);

  test("R6-S4: without B's Remove, B's next start puts back the entry A's edit took away", async () => {
    const { t, B, C } = await crashed();
    expect(await t.nextAs([B, C], "b", "forget", "a")).toEqual({ ok: true });
    expect(t.files()).toHaveLength(1);
    expect(await t.nextAs([B, C], "b", "recover")).toEqual({ ok: true });
    expect([t.stored(), t.files()]).toEqual([{ acme: { type: "http", url: url("old") } } as never, []]);
  }, 60_000);

  test("R6-S4: removing A when no account is left in its folder drops its copy, once its command is seen gone", async () => {
    const { t, C } = await crashed();
    expect(await t.nextAs([C], "c", "forget", "a")).toEqual({ ok: true });
    expect(t.files()).toEqual([]);
    expect(t.stored()).toEqual({});
  }, 60_000);
});
