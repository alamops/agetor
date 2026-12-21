/**
 * A core that does one thing with the server `acme` of one account, for tests that end it in the middle: argv is the account's
 * folder, then `edit <url>`, `add <url>`, `remove [own]` or `list` (the rows of the account's window), and `recover` first does
 * what a start does beside it (alone: to its end). `forget <id>` does to the journal what removing that account from Agetor does
 * (`claudeExtForgetHarness`). It uses the real runner, journal and account lock, and the `claude` of `AGETOR_CLAUDE_BIN`. Prints
 * the answer as one line of JSON.
 *
 * The accounts it knows are `EDIT_CORE_ACCOUNTS` (JSON `[{id, label, home}]`, all Claude accounts), by default the one account
 * "a" in the folder of argv; one that is not there was removed. It acts as `EDIT_CORE_AS`, by default "a".
 */
import { makeClaudeCli } from "../../claude-ext/claude-cli.ts";
import { makeConfigRead } from "../../claude-ext/config-read.ts";
import { dropHarnessServerEdits, recoverServerEdits, serversHomeOf } from "../../claude-ext/server-edit-journal.ts";
import { makeServers, type ServersDeps } from "../../claude-ext/servers.ts";
import type { ExtSession } from "../../claude-ext/types.ts";
import type { ExtContext } from "../../../shared/claude-ext.ts";
import type { Harness } from "../../../shared/types.ts";
import { withAccountConfigLock } from "../../harness-mirror.ts";
import { systemProcessTable, type ProcessTable } from "../../host/process-tree.ts";

/** The answer is alone on stdout: the lock reads the accounts from the database, which says that it was opened. */
const say = console.log.bind(console);
console.log = console.info = console.error;

const [home, ...steps] = process.argv.slice(2) as [string, ...string[]];
const dataDir = process.env.AGETOR_DATA_DIR!;
const known = process.env.EDIT_CORE_ACCOUNTS ? (JSON.parse(process.env.EDIT_CORE_ACCOUNTS) as { id: string; label: string; home: string }[]) : [{ id: "a", label: "A", home }];
const accounts = known.map((a) => ({ id: a.id, kind: "claude-code", label: a.label, home: a.home }) as Harness);
const as = process.env.EDIT_CORE_AS ?? "a";
const label = accounts.find((h) => h.id === as)?.label ?? as.toUpperCase();
const cli = makeClaudeCli({ harnessEnv: () => ({}), resolveBin: () => process.env.AGETOR_CLAUDE_BIN! });
const getHarness = async (id: string): Promise<Harness | null> => accounts.find((h) => h.id === id) ?? null;
const write = async <T>(id: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>): Promise<T> =>
  withAccountConfigLock(id, () => fn({ writeAccount: id, members: [id], mirrorsSettings: false }));
const session = {
  kind: "child", harnessId: as, cwd: "/", repoKey: null,
  call: async (op: string) => (op === "status" ? [] : { dynamic: [], launch: { disabledMcpjsonServers: [], deniedMcpServers: [], strict: false } }),
} as unknown as ExtSession;

const servers = makeServers({
  sessions: { get: async () => session, turnOpen: () => false, hasConversation: () => false, holdOpen: () => {}, live: () => [] },
  childOnAccount: async () => session,
  approvals: {} as ServersDeps["approvals"],
  // Asked by a list only.
  census: { stored: async () => null } as unknown as ServersDeps["census"],
  notices: { noteStatus: async () => {} } as unknown as ServersDeps["notices"],
  config: makeConfigRead(),
  cli,
  accountWrite: Object.assign(write, {
    check: async () => {},
    withCopy: async <T>(id: string, fn: Parameters<typeof write<T>>[1]) => ({ result: await write(id, fn), copied: true, stacked: false, kept: [] }),
  }) as ServersDeps["accountWrite"],
  lockAccount: withAccountConfigLock,
  afterChange: async () => ({ waiting: 0, held: false }),
  claimServerSwitch: async () => {},
  dataDir,
  getTask: async () => null,
  getHarness,
  isTrusted: async () => true,
  context: async () => ({ harnessId: as, harnessLabel: label, taskId: null, project: "account", scopes: ["user"], stack: null }) as unknown as ExtContext,
  commandWaitMs: 1_000,
});

if (steps[0] === "forget") {
  const removed = steps[1]!;
  // As `claudeExtForgetHarness`: where the remaining Claude accounts keep their servers.
  const others = accounts.filter((h) => h.kind === "claude-code" && h.id !== removed).map(serversHomeOf);
  // What it drops in the background (a file whose command it looks at first, and the pass under the account's lock) is done
  // before this core ends, as in a core that keeps running: every look at a process has answered, and what follows it has run.
  const system = systemProcessTable();
  let looking = 0;
  const table: ProcessTable = {
    ...system,
    read: (pid) => {
      looking += 1;
      return system.read(pid).finally(() => {
        looking -= 1;
      });
    },
  };
  dropHarnessServerEdits(dataDir, removed, { others, table, commandWaitMs: 1_000 });
  await withAccountConfigLock(removed, async () => {});
  for (;;) {
    await new Promise((resolve) => setImmediate(resolve));
    if (looking === 0) break;
    await Bun.sleep(10);
  }
  say(JSON.stringify({ ok: true }));
  process.exit(0);
}
if (steps[0] === "recover") {
  steps.shift();
  const recovery = recoverServerEdits({ dataDir, cli, getHarness, accounts: async () => accounts, log: () => {}, commandWaitMs: 1_000 });
  if (steps.length === 0) {
    await recovery;
    say(JSON.stringify({ ok: true }));
    process.exit(0);
  }
  await Bun.sleep(100);
}
const answer = steps[0] === "edit"
  ? servers.edit({ harness: as }, "acme", { definition: { type: "http", url: steps[1]! }, scope: "user" })
  : steps[0] === "add"
    ? servers.add({ harness: as }, { name: "acme", definition: { type: "http", url: steps[1]! }, scope: "user" })
    : steps[0] === "list"
      ? servers.list({ harness: as }).then((r) => r.servers)
      : servers.remove({ harness: as }, "acme", "user", steps[1] === "own");
say(JSON.stringify(await answer.catch((e: Error) => ({ failed: e.message }))));
process.exit(0);
