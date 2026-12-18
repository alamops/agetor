/**
 * A core that does one thing with the server `acme` of one account, for tests that end it in the middle: argv is the account's
 * folder, then `edit <url>`, `add <url>` or `remove`, and `recover` first does what a start does beside it (alone: to its end). It uses the real runner, journal
 * and account lock, and the `claude` of `AGETOR_CLAUDE_BIN`. Prints the answer as one line of JSON.
 */
import { makeClaudeCli } from "../../claude-ext/claude-cli.ts";
import { makeConfigRead } from "../../claude-ext/config-read.ts";
import { recoverServerEdits } from "../../claude-ext/server-edit-journal.ts";
import { makeServers, type ServersDeps } from "../../claude-ext/servers.ts";
import type { ExtSession } from "../../claude-ext/types.ts";
import type { ExtContext } from "../../../shared/claude-ext.ts";
import type { Harness } from "../../../shared/types.ts";
import { withAccountConfigLock } from "../../harness-mirror.ts";

const [home, ...steps] = process.argv.slice(2) as [string, ...string[]];
const dataDir = process.env.AGETOR_DATA_DIR!;
const harness = { id: "a", kind: "claude-code", label: "A", home } as Harness;
const cli = makeClaudeCli({ harnessEnv: () => ({}), resolveBin: () => process.env.AGETOR_CLAUDE_BIN! });
const getHarness = async (id: string): Promise<Harness | null> => (id === "a" ? harness : null);
const write = async <T>(_id: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>): Promise<T> =>
  withAccountConfigLock("a", () => fn({ writeAccount: "a", members: ["a"], mirrorsSettings: false }));
const session = {
  kind: "child", harnessId: "a", cwd: "/", repoKey: null,
  call: async (op: string) => (op === "status" ? [] : { dynamic: [], launch: { disabledMcpjsonServers: [], deniedMcpServers: [], strict: false } }),
} as unknown as ExtSession;

const servers = makeServers({
  sessions: { get: async () => session, turnOpen: () => false, hasConversation: () => false, holdOpen: () => {}, live: () => [] },
  childOnAccount: async () => session,
  approvals: {} as ServersDeps["approvals"],
  census: {} as ServersDeps["census"],
  notices: {} as ServersDeps["notices"],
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
  context: async () => ({ harnessId: "a", harnessLabel: "A", taskId: null, project: "account", scopes: ["user"], stack: null }) as unknown as ExtContext,
  commandWaitMs: 1_000,
});

if (steps[0] === "recover") {
  steps.shift();
  const recovery = recoverServerEdits({ dataDir, cli, getHarness, log: () => {}, commandWaitMs: 1_000 });
  if (steps.length === 0) {
    await recovery;
    console.log(JSON.stringify({ ok: true }));
    process.exit(0);
  }
  await Bun.sleep(100);
}
const answer = steps[0] === "edit"
  ? servers.edit({ harness: "a" }, "acme", { definition: { type: "http", url: steps[1]! }, scope: "user" })
  : steps[0] === "add"
    ? servers.add({ harness: "a" }, { name: "acme", definition: { type: "http", url: steps[1]! }, scope: "user" })
    : servers.remove({ harness: "a" }, "acme", "user");
console.log(JSON.stringify(await answer.catch((e: Error) => ({ failed: e.message }))));
process.exit(0);
