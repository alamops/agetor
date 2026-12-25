/**
 * TI5 (docs/plans/claude-mcp-plugins-parity.md §5): `agetor claude …` against the real core, in this process on a free port,
 * with the CLI's own token and the Claude stub. The core is found the way the binary finds it, through a creds file, in a
 * folder of this test; `--no-daemon` keeps a command that finds none from starting one.
 *
 * A command runs in this process (`agetor`), or as the real program (`agetorProcess`) where the exit code, stdin or a signal is
 * the point. Waits are real conditions: the CLI's own pauses are handed in.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { STUB_MARKETPLACE, readStubCommands, readStubStarts, seedStubExt, type StubExtSeed } from "../../bun/fixtures/claude/index.ts";
import { setupClaudeSdkSuite } from "../../bun/claude-sdk-driver-test-util.ts";
import { EXT_MASK, isExtPending, type ClaudeExtRoute, type ClaudeExtRoutes, type ExtPending, type ExtScope } from "../../shared/claude-ext.ts";

const WINDOWS_SKIP = process.platform === "win32";
const CLI = path.resolve(import.meta.dir, "..", "index.ts");
const ESC = "\u001b";

const { ROOT, orchestrator, driver, runs, until, waitColumn, untilHanging, hostPidOfRun, pidAlive, workdir } = await setupClaudeSdkSuite(() => import("../../bun/db.ts"));
const { db, harnesses } = await import("../../bun/db.ts");
const { snapshotHarnessState } = await import("../../bun/test-harness-state.ts");
const { snapshotTestTasks } = await import("../../bun/test-data-dir.ts");
const { CLI_TOKEN } = await import("../../bun/api-config.ts");
const { writeCoreCreds } = await import("../../bun/core-creds.ts");
const { getClaudeExt } = await import("../../bun/claude-ext/index.ts");
const { AgetorClient, ApiError } = await import("../api-client.ts");
const { isTTY, setPlain } = await import("../output.ts");
const { cmdClaudeExt } = await import("./claude-ext.ts");
type Deps = NonNullable<Parameters<typeof cmdClaudeExt>[3]>;

/** Only the creds file is in it: the CLI looks for its core here and nowhere else. */
const CLI_DATA = path.join(ROOT, "cli-data");
/** The port the server got. Known once it runs. */
let PORT = 0;

/* ── Running a command ──────────────────────────────────────────────────── */

interface Ran {
  code: number;
  out: string;
  err: string;
}

/** Without the line that says a request became a job: whether one does depends on how busy this machine is. */
const settledErr = (err: string): string => err.replace(/^still working….*\n/gm, "");

const NO_TERMINAL = { stdout: false, stdin: false, controlling: false };

/** `agetor claude …` in this process: what it printed, and the exit code `index.ts` would leave. One at a time. */
async function agetor(args: string[], o: { stdin?: string; deps?: Deps } = {}): Promise<Ran> {
  const ran: Ran = { code: 0, out: "", err: "" };
  const before = process.exitCode;
  process.exitCode = 0;
  const stdout = spyOn(process.stdout, "write").mockImplementation((text) => ((ran.out += String(text)), true));
  const stderr = spyOn(process.stderr, "write").mockImplementation((text) => ((ran.err += String(text)), true));
  try {
    const json = args.includes("--json");
    await cmdClaudeExt(args.filter((a) => a !== "--json"), { json, plain: true, noDaemon: true, dataDir: CLI_DATA, port: PORT }, undefined, {
      tty: NO_TERMINAL,
      sleep: () => Bun.sleep(50),
      ...(o.stdin === undefined ? {} : { readStdin: async () => o.stdin! }),
      ...o.deps,
    });
    ran.code = Number(process.exitCode);
  } catch (e) {
    ran.code = 1;
    ran.err += `error: ${(e as Error).message}\n`;
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
    process.exitCode = before ?? 0;
  }
  ran.err = settledErr(ran.err);
  return ran;
}

/** As `agetor`, for a step that has to work. */
async function works(args: string[], o: Parameters<typeof agetor>[1] = {}): Promise<string> {
  const ran = await agetor(args, o);
  expect(ran, args.join(" ")).toMatchObject({ code: 0, err: expect.not.stringContaining("error") });
  return ran.out;
}

/** The real program. Its environment is written out, so nothing of this machine's Agetor or Claude is in it. */
function startProcess(args: string[], stdin?: string) {
  return Bun.spawn([process.execPath, CLI, "--data-dir", CLI_DATA, "--port", String(PORT), "--no-daemon", "claude", ...args], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? "", HOME: path.join(ROOT, "home"), TMPDIR: ROOT, AGETOR_DATA_DIR: CLI_DATA, AGETOR_API_PORT: String(PORT) },
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function agetorProcess(args: string[], stdin?: string): Promise<Ran> {
  const proc = startProcess(args, stdin);
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err: settledErr(err) };
}

/** The arguments of the one printed line that holds `agetor claude <verb>`, as a shell would read them. */
function suggested(out: string, verb: string): string[] {
  const line = out.split("\n").find((l) => l.includes(`agetor claude ${verb}`));
  if (!line) throw new Error(`no "agetor claude ${verb}" in:\n${out}`);
  return line.slice(line.indexOf("agetor claude ") + "agetor claude ".length).trim().split(/\s+/).map((w) => w.replace(/^'(.*)'$/, "$1"));
}

/* ── Accounts, repositories and the route's own answers ─────────────────── */

let client: InstanceType<typeof AgetorClient>;

interface Account {
  id: string;
  home: string;
  on: string[];
}

const readJson = (file: string): Record<string, unknown> => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

function account(id: string, o: { seed?: StubExtSeed; mcpServers?: Record<string, unknown>; settings?: object } = {}): Account {
  const home = path.join(ROOT, id);
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: o.mcpServers ?? {} }));
  if (o.settings) writeFileSync(path.join(home, "settings.json"), JSON.stringify(o.settings, null, 2));
  seedStubExt(home, { account: { email: `${id}@example.invalid`, organization: "Fixture", subscriptionType: "max" }, ...o.seed });
  harnesses.insert({ id, kind: "claude-code", label: `Account ${id}`, home, env: {} });
  return { id, home, on: ["--harness", id] };
}

/** A trusted git repository with a `.mcp.json`. */
function repository(mcpServers: Record<string, unknown>): string {
  const dir = workdir("repo");
  const git = Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: dir, stdout: "ignore", stderr: "ignore" });
  expect(git.exitCode).toBe(0);
  writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify({ mcpServers }));
  return dir;
}

async function taskIn(dir: string, agent: string, prompt = "say hello"): Promise<string> {
  const made = await orchestrator.createTask({ title: `ext ${agent}`, prompt, agent, workdir: dir, isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
  if ("error" in made) throw new Error(made.error);
  return made.task.id;
}

const query = (scope: ExtScope): string => new URLSearchParams({ ...scope }).toString();

/** What a list route answers, read beside the CLI. */
async function route<R extends ClaudeExtRoute & `GET ${string}`>(key: R, scope: ExtScope): Promise<ClaudeExtRoutes[R]["response"]> {
  const res = await fetch(`http://127.0.0.1:${PORT}${key.slice("GET ".length)}?${query(scope)}`, { headers: { authorization: `Bearer ${CLI_TOKEN}` } });
  expect(res.status, key).toBe(200);
  return (await res.json()) as ClaudeExtRoutes[R]["response"];
}

const statusOfServer = async (scope: ExtScope, name: string): Promise<string | undefined> =>
  (await route("GET /claude-ext/servers", scope)).servers.find((s) => s.name === name)?.status;

/** A session that was just started still connects: the servers of the scope once each has an outcome. */
async function settledServers(scope: ExtScope): Promise<ClaudeExtRoutes["GET /claude-ext/servers"]["response"]> {
  let body = await route("GET /claude-ext/servers", scope);
  await until(async () => !(body = await route("GET /claude-ext/servers", scope)).servers.some((s) => s.status === "pending"), 20_000, "every server to have an outcome");
  return body;
}

/** Every file below some folders and what it holds, without the stub's own records and git's. */
function filesOf(...dirs: string[]): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (name === ".git" || name.startsWith(".stub-ext-") || name === ".stub-ext.lock") continue;
      const file = path.join(dir, name);
      if (lstatSync(file).isDirectory()) walk(file);
      else found[file] = readFileSync(file, "utf8");
    }
  };
  for (const dir of dirs) walk(dir);
  return found;
}

function skillFolder(name: string): string {
  const dir = path.join(ROOT, "skills-to-import", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Tidies things\n---\nDo it.\n`);
  writeFileSync(path.join(dir, "run.sh"), "#!/bin/sh\necho tidy\n");
  chmodSync(path.join(dir, "run.sh"), 0o755);
  return dir;
}

const HOOK = { event: "PostToolUse", matcher: "Edit", config: { type: "command", command: "echo edited" } };
const NEEDS_SIGN_IN = { type: "http", url: "https://needs-auth.example.invalid/mcp" };

describe.skipIf(WINDOWS_SKIP)("agetor claude against a real core", () => {
  const restoreHarnesses = snapshotHarnessState();
  const restoreTasks = snapshotTestTasks(db);
  const started: string[] = [];
  let server: { port: number; stop: (force?: boolean) => void } | undefined;

  beforeAll(async () => {
    const before = process.env.AGETOR_API_PORT;
    process.env.AGETOR_API_PORT = "0";
    server = (await import("../../bun/server.ts")).startApiServer() as unknown as NonNullable<typeof server>;
    PORT = server.port;
    if (before === undefined) delete process.env.AGETOR_API_PORT;
    else process.env.AGETOR_API_PORT = before;
    mkdirSync(CLI_DATA, { recursive: true });
    // As `headless.ts` hands it over. The master token is in no file.
    writeCoreCreds({ port: PORT, token: CLI_TOKEN, pid: process.pid, kind: "cli-daemon", version: "test", startedAt: Date.now() }, CLI_DATA);
    client = new AgetorClient({ port: PORT, token: CLI_TOKEN });
    setPlain(true);
  });

  afterAll(async () => {
    setPlain(!isTTY);
    for (const id of started) await orchestrator.deleteTask(id).catch(() => undefined);
    for (const h of harnesses.list()) if (h.id.startsWith("cx-")) await getClaudeExt().sessions.closeForHarness(h.id);
    server?.stop(true);
    restoreTasks();
    restoreHarnesses();
  }, 60_000);

  test("I5.1 `ls --json` of every area prints the route's body and nothing else, for an account and for a task", async () => {
    const a = account("cx-lists", {
      mcpServers: { notes: { type: "http", url: "https://notes.example.invalid/mcp" } },
      settings: { permissions: { allow: ["Bash(ls)"], additionalDirectories: ["/tmp/shared"] }, hooks: { PostToolUse: [{ matcher: "Edit", hooks: [HOOK.config] }] } },
    });
    const dir = repository({ "repo-tool": { type: "http", url: "https://repo.example.invalid/mcp" } });
    const task = await taskIn(dir, a.id);
    await works(["marketplace", "add", STUB_MARKETPLACE, ...a.on, "--yes"]);
    await works(["plugin", "install", "notes@fixture-market", ...a.on, "--yes"]);

    const AREAS = [
      ["mcp", "GET /claude-ext/servers"], ["plugin", "GET /claude-ext/plugins"], ["marketplace", "GET /claude-ext/plugins"],
      ["skills", "GET /claude-ext/skills"], ["permissions", "GET /claude-ext/rules"], ["hooks", "GET /claude-ext/hooks"],
    ] as const;
    for (const [scope, flags] of [[{ harness: a.id }, a.on], [{ task }, ["--task", task]]] as const) {
      await settledServers(scope);
      // The installed plugin has a server, so the account's servers are compared once; the answer carries when.
      await until(async () => (await route("GET /claude-ext/servers", scope)).censusAt !== null, 20_000, "the servers to have been compared");
      for (const [area, key] of AREAS) {
        const body = await route(key, scope);
        const ran = await agetor([area, "ls", ...flags, "--json"]);
        expect({ ...ran, out: JSON.parse(ran.out) as unknown }, `${area} ${JSON.stringify(scope)}`).toEqual({ code: 0, out: body, err: "" });
      }
    }
    // The bodies compared above had something in them.
    const servers = (await route("GET /claude-ext/servers", { task })).servers.map((s) => [s.name, s.status]);
    expect(servers).toContainEqual(["notes", "connected"]);
    expect(servers).toContainEqual(["repo-tool", "held-new"]);
    const { installed, marketplaces } = await route("GET /claude-ext/plugins", { task });
    expect([installed.some((p) => p.id === "notes@fixture-market"), marketplaces.map((m) => m.name)]).toEqual([true, ["fixture-market"]]);
    expect((await route("GET /claude-ext/skills", { task })).skills.map((s) => s.name)).toContain("notes:take-notes");
    const rules = await route("GET /claude-ext/rules", { task });
    expect([rules.rules.map((r) => r.rule), rules.folders.map((f) => f.folder)]).toEqual([["Bash(ls)"], ["/tmp/shared"]]);
    expect((await route("GET /claude-ext/hooks", { task })).hooks.map((h) => h.text)).toContain("echo edited");
  }, 90_000);

  test("I5.2 `mcp add-json <name> -` reads the definition and the client secret on stdin, and no secret is printed", async () => {
    const a = account("cx-stdin");
    const secrets = { header: "hdr-5f1c9a7e", query: "qry-77b0d2c4", env: "env-19ce44ab", client: "cli-0a8d3f62" };
    const everySecret = Object.values(secrets);
    const printsNone = (ran: Ran): void => {
      for (const s of everySecret) expect(`${ran.out}${ran.err}`).not.toContain(s);
    };
    const remote = { type: "http", url: `https://tools.example.invalid/mcp?key=${secrets.query}`, headers: { Authorization: `Bearer ${secrets.header}` } };
    const local = { command: "node", args: ["tool.js"], env: { TOOL_KEY: secrets.env } };

    // The confirmation shows the definition with its secrets masked. A "no" adds nothing.
    const questions: string[] = [];
    const shown = await agetor(["mcp", "add-json", "local-tool", "-", ...a.on], { stdin: JSON.stringify(local), deps: { confirm: async (q) => (questions.push(q), false) } });
    expect([shown.code, questions]).toEqual([0, ["Add local-tool?"]]);
    expect(shown.out).toContain(`"TOOL_KEY": "${EXT_MASK}"`);
    printsNone(shown);
    expect(readJson(path.join(a.home, ".claude.json")).mcpServers).toEqual({});

    const added = await agetorProcess(["mcp", "add-json", "tools", "-", "--client-secret", ...a.on, "--yes"], `${JSON.stringify(remote)}\n${secrets.client}\n`);
    expect(added).toMatchObject({ code: 0, err: "" });
    expect(added.out).toContain("added tools");
    const addedJson = await agetorProcess(["mcp", "add-json", "local-tool", "-", ...a.on, "--yes", "--json"], JSON.stringify(local));
    expect([addedJson.code, JSON.parse(addedJson.out)]).toMatchObject([0, { ok: true, added: ["local-tool"] }]);

    // What came on stdin is what was stored: the values are there, the client secret went to Claude another way.
    const stored = readJson(path.join(a.home, ".claude.json")).mcpServers;
    expect(stored).toMatchObject({ tools: remote, "local-tool": local });
    expect(readJson(path.join(a.home, ".stub-ext.json")).clientSecrets).toEqual({ tools: true });

    const listed = await agetor(["mcp", "ls", ...a.on]);
    expect(listed.out).toContain("tools");
    const listedJson = await agetor(["mcp", "ls", ...a.on, "--json"]);
    expect(listedJson.out).toContain(EXT_MASK);

    // A `claude` that fails and quotes what it read.
    const b = account("cx-stdin-fails", { seed: { knobs: { cliFail: { "mcp add-json": "could not use {stdin}" } } } });
    const failed = await agetorProcess(["mcp", "add-json", "local-tool", "-", ...b.on, "--yes"], JSON.stringify(local));
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("could not use");
    for (const ran of [added, addedJson, listed, listedJson, failed]) printsNone(ran);

    const argvs = [a, b].flatMap(({ home }) => readStubCommands(home).map((c) => c.argv.join(" "))).filter((c) => c.startsWith("mcp add-json"));
    expect(argvs.length).toBeGreaterThanOrEqual(3);
    for (const s of everySecret) expect(argvs.join("\n")).not.toContain(s);
  }, 90_000);

  test("I5.3 what asks first: with no terminal and no --yes it exits 1 and changes nothing, with --yes it is done", async () => {
    const a = account("cx-consent");
    const dir = repository({ "repo-tool": { command: "node", args: ["tool.js"] } });
    const task = await taskIn(dir, a.id);
    const skill = skillFolder("tidy");
    const onTask = ["--task", task];
    const approvalOf = async () => (await route("GET /claude-ext/servers", { task })).servers.find((s) => s.name === "repo-tool")?.project?.state;
    // There has to be a plugin to refuse the install of.
    await works(["marketplace", "add", STUB_MARKETPLACE, ...a.on, "--yes"]);
    await works(["marketplace", "rm", "fixture-market", ...a.on]);
    expect(await approvalOf()).toBe("new");

    const ASKING: { name: string; args: string[]; stdin?: string; done: () => unknown }[] = [
      {
        name: "marketplace add", args: ["marketplace", "add", STUB_MARKETPLACE, ...a.on],
        done: () => expect(readJson(path.join(a.home, "plugins", "known_marketplaces.json"))).toHaveProperty("fixture-market"),
      },
      {
        name: "plugin install", args: ["plugin", "install", "notes@fixture-market", ...a.on],
        done: () => expect(readJson(path.join(a.home, "settings.json")).enabledPlugins).toEqual({ "notes@fixture-market": true }),
      },
      { name: "mcp approve", args: ["mcp", "approve", "repo-tool", ...onTask], done: async () => expect(await approvalOf()).toBe("approved") },
      {
        name: "hooks add", args: ["hooks", "add", "-", ...a.on], stdin: JSON.stringify(HOOK),
        done: () => expect(readJson(path.join(a.home, "settings.json")).hooks).toEqual({ PostToolUse: [{ matcher: "Edit", hooks: [HOOK.config] }] }),
      },
      {
        name: "skills import", args: ["skills", "import", skill, ...a.on],
        done: () => expect(readFileSync(path.join(a.home, "skills", "tidy", "SKILL.md"), "utf8")).toBe(readFileSync(path.join(skill, "SKILL.md"), "utf8")),
      },
    ];

    const before = filesOf(a.home, dir);
    const commands = readStubCommands(a.home).length;
    const refused = await Promise.all(ASKING.map((v) => agetorProcess(v.args, v.stdin)));
    for (const [i, ran] of refused.entries()) {
      expect(ran, ASKING[i]!.name).toMatchObject({ code: 1, out: "" });
      expect(ran.err, ASKING[i]!.name).toContain(`'agetor claude ${ASKING[i]!.name}' asks before it changes anything`);
    }
    expect(filesOf(a.home, dir)).toEqual(before);
    expect(readStubCommands(a.home).slice(commands)).toEqual([]);
    expect(await approvalOf()).toBe("new");

    for (const v of ASKING) {
      const ran = await agetorProcess([...v.args, "--yes"], v.stdin);
      expect(ran, v.name).toMatchObject({ code: 0, err: "" });
      await v.done();
    }
    expect(filesOf(a.home, dir)).not.toEqual(before);
    // A plugin that is installed by running a command: `--yes` accepts the one Claude reported.
    expect(await agetorProcess(["plugin", "install", "built@fixture-market", ...a.on, "--yes"])).toMatchObject({ code: 0 });
    expect(readJson(path.join(a.home, "settings.json")).enabledPlugins).toHaveProperty(["built@fixture-market"], true);
    const accepted = readStubCommands(a.home).filter((c) => c.argv.includes("--accept-command"));
    expect(accepted.map((c) => c.argv[c.argv.indexOf("--accept-command") + 1])).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
  }, 120_000);

  /** The sign-in address a command printed. */
  const linkIn = (out: string): URL => new URL(/https:\/\/auth\.stub\.invalid\/\S+/.exec(out)![0]);
  /** Where the browser ends after that address: Claude's own callback. */
  const callbackOf = (link: URL): string => `${link.searchParams.get("redirect_uri")}?code=ok&state=${link.searchParams.get("state")}`;

  test("I5.4 `mcp login --no-wait` prints the address; without it the command returns once the server is connected", async () => {
    const CONNECTOR = "claude.ai Planner";
    const a = account("cx-login", {
      mcpServers: { tracker: NEEDS_SIGN_IN, wiki: NEEDS_SIGN_IN },
      seed: { connectors: [{ name: CONNECTOR, url: "https://planner.example.invalid/mcp", status: "needs-auth" }] },
    });
    const scope = { harness: a.id };

    const printed = await agetor(["mcp", "login", "wiki", ...a.on, "--no-wait"], { deps: { sleep: () => Promise.reject(new Error("it waited")) } });
    expect(printed).toMatchObject({ code: 0, err: "" });
    expect((await settledServers(scope)).servers.find((s) => s.name === "wiki")?.status).toBe("needs-auth");
    // The address is the real one: what the browser ends on finishes the sign-in, as the printed hint says.
    const finish = suggested(printed.out, "mcp login wiki");
    expect(finish).toEqual(["mcp", "login", "wiki", "--callback", "-", ...a.on]);
    expect((await agetorProcess(finish, `${callbackOf(linkIn(printed.out))}\n`)).out).toContain("wiki: connected");

    // The command looks, finds no sign-in, and looks again; only then is the sign-in finished, from elsewhere.
    let pauses = 0;
    let between: string | undefined;
    const printedSoFar: string[] = [];
    const waited = await agetor(["mcp", "login", "tracker", ...a.on], {
      deps: {
        sleep: async () => {
          pauses += 1;
          if (pauses === 1) return;
          if (pauses > 2) throw new Error("it went on waiting for a connected server");
          between = await statusOfServer(scope, "tracker");
          const link = linkIn((process.stdout.write as unknown as { mock: { calls: string[][] } }).mock.calls.join(""));
          printedSoFar.push((await agetorProcess(["mcp", "login", "tracker", "--callback", "-", ...a.on], callbackOf(link))).out);
        },
      },
    });
    expect([pauses, between, printedSoFar]).toEqual([2, "needs-auth", ["✓ tracker: connected\n"]]);
    expect(waited).toMatchObject({ code: 0, err: "" });
    expect(waited.out).toEndWith("✓ tracker is connected\n");
    expect(await statusOfServer(scope, "tracker")).toBe("connected");

    // claude.ai tells nobody that a connector was signed in, so each look is a reconnect.
    let looks = 0;
    const connector = await agetor(["mcp", "login", CONNECTOR, ...a.on], {
      deps: {
        sleep: async (ms) => {
          if (ms < 10_000) return Bun.sleep(50); // a look that became a job
          looks += 1;
          if (looks === 2) {
            const seed = readJson(path.join(a.home, ".stub-ext.json")) as StubExtSeed;
            seedStubExt(a.home, { ...seed, auth: { ...seed.auth, [CONNECTOR]: "in" } });
          }
          if (looks > 2) throw new Error("it went on waiting for a connected server");
        },
      },
    });
    expect([looks, connector.code, connector.err]).toEqual([2, 0, ""]);
    expect(connector.out).toEndWith(`✓ ${CONNECTOR} is connected\n`);
  }, 90_000);

  test("I5.4 Ctrl+C while `mcp login` or `login` waits ends the command; the sign-in stays open and can be finished", async () => {
    const a = account("cx-interrupt", { mcpServers: { tracker: NEEDS_SIGN_IN }, seed: { account: { loggedIn: false } } });
    /** Ctrl+C once the command says that it waits. */
    const interrupted = async (args: string[]): Promise<string> => {
      const proc = startProcess([...args, ...a.on]);
      let out = "";
      const decoder = new TextDecoder();
      const reading = (async () => {
        const reader = proc.stdout.getReader();
        for (let part = await reader.read(); !part.done; part = await reader.read()) {
          out += decoder.decode(part.value, { stream: true });
        }
      })();
      try {
        await until(async () => out.includes("waiting") || proc.exitCode !== null, 60_000, `${args.join(" ")} to wait`);
        expect([proc.exitCode, proc.signalCode], out).toEqual([null, null]);
        proc.kill("SIGINT");
        await until(async () => proc.exitCode !== null || proc.signalCode !== null, 20_000, `${args.join(" ")} to end at Ctrl+C`);
      } finally {
        proc.kill("SIGKILL");
      }
      await reading;
      expect([proc.signalCode === "SIGINT" || proc.exitCode === 130, await new Response(proc.stderr).text()]).toEqual([true, ""]);
      return out;
    };

    const server = await interrupted(["mcp", "login", "tracker"]);
    expect(await statusOfServer({ harness: a.id }, "tracker")).toBe("needs-auth");
    const finished = await agetor(["mcp", "login", "tracker", "--callback", "-", ...a.on], { stdin: callbackOf(linkIn(server)) });
    expect(finished).toMatchObject({ code: 0, out: "✓ tracker: connected\n" });

    const own = await interrupted(["login"]);
    expect((await route("GET /claude-ext/account", { harness: a.id })).signIn).toBe("open");
    const state = new URL(/https:\/\/login\.stub\.invalid\/\S+/.exec(own)![0]).searchParams.get("state");
    const code = suggested(own, "login --code -");
    const signedIn = await agetor(code, { stdin: `good-code#${state}\n` });
    expect(signedIn).toMatchObject({ code: 0, err: "" });
    expect(signedIn.out).toContain("✓ signed in to Account cx-interrupt");
  }, 120_000);

  test("I5.5 a server name with escape sequences is printed escaped", async () => {
    const a = account("cx-escapes");
    // Sets the window title, clears the screen, an 8-bit CSI, and turns the text around.
    const hostile = `tool${ESC}]0;owned\u0007${ESC}[2J\u009b31m\u202edne`;
    const escaped = "tool\\u001b]0;owned\\u0007\\u001b[2J\\u009b31m\\u202edne";
    const task = await taskIn(repository({ [hostile]: { command: "node", args: [`${ESC}[31mred`] } }), a.id);
    started.push(task);
    const on = ["--task", task];
    // With a session, `status` tells what waits in the task as well.
    const run = await orchestrator.startTask(task);
    if ("error" in run) throw new Error(run.error);
    await waitColumn(task, "review", 60_000);
    expect((await route("GET /claude-ext/servers", { task })).servers.map((s) => [s.name, s.status])).toEqual([[hostile, "held-new"]]);

    const questions: string[] = [];
    const ran = [
      await agetor(["mcp", "ls", ...on]),
      await agetor(["status", ...on]),
      await agetor(["mcp", "approve", hostile, ...on], { deps: { confirm: async (q) => (questions.push(q), false) } }),
      await agetor(["mcp", "approve", hostile, "--folder", "/elsewhere", "--yes", ...on]),
      await agetorProcess(["mcp", "reject", hostile, ...on]),
    ];
    expect(ran.map((r) => r.code)).toEqual([0, 0, 0, 1, 0]);
    for (const [i, r] of [...ran.map((x) => `${x.out}${x.err}`), questions.join("\n")].entries()) {
      expect(r, `output ${i}`).toContain(escaped);
      // eslint-disable-next-line no-control-regex
      expect(r, `output ${i}`).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/);
    }
    // The row was decided on by its real name, not by the printed one.
    expect((await route("GET /claude-ext/servers", { task })).servers.map((s) => [s.name, s.status])).toEqual([[hostile, "rejected"]]);
  }, 90_000);

  test("I5.6 `reload` brings a change from elsewhere into the session, `restart` ends it, and is refused while Claude works", async () => {
    const a = account("cx-session", { mcpServers: { notes: { type: "http", url: "https://notes.example.invalid/mcp" } } });
    const task = await taskIn(workdir("session"), a.id);
    started.push(task);
    const on = ["--task", task];
    const first = await orchestrator.startTask(task);
    if ("error" in first) throw new Error(first.error);
    await waitColumn(task, "review", 60_000);
    const pid = await hostPidOfRun(first.runId);
    expect(pidAlive(pid)).toBe(true);

    // As `claude mcp add` in a terminal would leave it.
    const file = path.join(a.home, ".claude.json");
    const config = readJson(file) as { mcpServers: Record<string, unknown> };
    writeFileSync(file, JSON.stringify({ ...config, mcpServers: { ...config.mcpServers, later: { type: "http", url: "https://later.example.invalid/mcp" } } }));
    const startsOf = (name: string) => readStubStarts(a.home).filter((s) => s.name === name);
    const [notes] = startsOf("notes");
    expect((await route("GET /claude-ext/servers", { task })).context.answeredBy).toBe("live");
    expect(await statusOfServer({ task }, "notes")).toBe("connected");
    // Stored but not in the running session: listed as not loaded, and not started.
    expect([await statusOfServer({ task }, "later"), startsOf("later")]).toEqual(["not-loaded", []]);
    expect(await works(["mcp", "ls", ...on])).toContain("not loaded in this session");
    expect(await works(["reload", ...on])).toContain("reloaded plugins, skills and MCP servers");
    await until(async () => (await statusOfServer({ task }, "later")) === "connected", 20_000, "the new server in the session");
    expect(startsOf("later").map((s) => s.pid)).toEqual([notes!.pid]);

    expect(await works(["restart", ...on])).toContain("the running Claude process and its background commands were ended");
    expect([pidAlive(pid), driver.sdkSessionOpen(task), (await route("GET /claude-ext/overview", { task })).session]).toEqual([false, false, "none"]);

    // The next message starts a new session. One that works is left alone.
    const sent = await orchestrator.sendInput(first.runId, "go on __stub_hang__");
    expect(sent.delivered).toBe(true);
    await until(async () => (await runs.listForTask(task)).some((r) => r.status === "running"), 30_000, "the next run");
    const next = (await runs.listForTask(task)).find((r) => r.status === "running")!;
    await untilHanging(task);
    const nextPid = await hostPidOfRun(next.id);
    expect(nextPid).not.toBe(pid);
    // Refused either way: for a moment the core still counts the host as starting, and says that instead.
    let refused = await agetor(["restart", ...on]);
    for (let i = 0; i < 50 && refused.err.includes("it is starting or ending"); i++) {
      await Bun.sleep(50);
      refused = await agetor(["restart", ...on]);
    }
    expect(refused).toMatchObject({ code: 1, out: "", err: "Claude is still working on this task. Restart the session when it is done.\n" });
    expect([pidAlive(nextPid), (await runs.get(next.id))?.status]).toEqual([true, "running"]);
    await orchestrator.cancelRun(next.id);
  }, 120_000);

  test("I5.6 `undo`, as the change itself printed it, puts the settings file back", async () => {
    const a = account("cx-undo", { settings: { permissions: { allow: ["Bash(ls)"] }, model: "kept" } });
    const file = path.join(a.home, "settings.json");
    const before = readFileSync(file, "utf8");
    const added = await works(["permissions", "add", "deny", "Bash(rm *)", ...a.on]);
    expect(readJson(file)).toEqual({ permissions: { allow: ["Bash(ls)"], deny: ["Bash(rm *)"] }, model: "kept" });

    const undo = suggested(added, "undo");
    expect(undo[0]).toBe("undo");
    expect(await works(undo)).toBe("✓ the settings file is as it was before that change\n");
    expect(readFileSync(file, "utf8")).toBe(before);

    // Once more there is something else in the file than that change left.
    const again = await agetor(undo);
    expect([again.code, again.out, readFileSync(file, "utf8")]).toEqual([1, "", before]);
    expect(again.err).not.toBe("");
  }, 60_000);

  /* ── Every call of the group, with the token the binary has ─────────────── */

  // `cli-scope-daemon.test.ts` holds this for the methods of `AgetorClient.prototype`. `claudeExt` is a property, so it is held here.
  describe("the CLI token is refused by no `client.claudeExt` call", () => {
    type Ext = InstanceType<typeof AgetorClient>["claudeExt"];
    type Key = keyof Ext;
    interface Row {
      /** 200 stands for an answer, a job's that followed it included. */
      status: number;
      call: (ext: Ext) => Promise<unknown>;
    }

    let h: { harness: string };
    let t: { task: string };
    const state = { link: "", previewId: "", backupId: "", hook: HOOK, signInState: "" };

    beforeAll(async () => {
      const a = account("cx-calls", { mcpServers: { tracker: NEEDS_SIGN_IN } });
      h = { harness: a.id };
      t = { task: await taskIn(repository({ "repo-tool": { command: "node" } }), a.id) };
    });

    async function ended<T>(reply: T | ExtPending): Promise<T> {
      if (!isExtPending(reply)) return reply;
      for (;;) {
        const job = await client.claudeExt.job(h, reply.jobId);
        if (job.state === "done") return job.result as T;
        if (job.state === "failed") throw new ApiError(job.status, job.error, job.error.error);
        await Bun.sleep(50);
      }
    }

    /** A row of the repository's file, as a decision sends it back. */
    const decision = async () => {
      const { folder, fingerprint } = (await route("GET /claude-ext/servers", t)).servers.find((s) => s.name === "repo-tool")!.project!;
      return { folder, fingerprint };
    };
    const PLUGIN = "reports@fixture-market";
    const RULE = { behavior: "allow", rule: "Bash(ls)" } as const;

    /** In the order they run: a later row uses what an earlier one made. A key of the client that has no row does not compile. */
    const ROWS: Record<Key, Row> = {
      overview: { status: 200, call: (x) => x.overview(t) },
      servers: { status: 200, call: (x) => x.servers(h) },
      addServer: { status: 200, call: (x) => x.addServer(h, { name: "extra", definition: { type: "http", url: "https://extra.example.invalid/mcp" }, scope: "user" }) },
      editServer: { status: 200, call: (x) => x.editServer(h, "extra", { definition: { type: "http", url: "https://other.example.invalid/mcp" }, scope: "user" }) },
      toggleServer: { status: 200, call: (x) => x.toggleServer(t, "extra", { enabled: false }) },
      removeServer: { status: 200, call: (x) => x.removeServer(h, "extra", { scope: "user" }) },
      reconnectServer: { status: 200, call: (x) => x.reconnectServer(h, "tracker") },
      signIn: {
        status: 200,
        call: async (x) => {
          state.link = (await x.signIn(h, "tracker")).authUrl!;
        },
      },
      signInCallback: { status: 200, call: (x) => x.signInCallback(h, "tracker", { url: callbackOf(new URL(state.link)) }) },
      signOut: { status: 200, call: (x) => x.signOut(h, "tracker") },
      signInCancel: { status: 200, call: (x) => x.signInCancel(h, "tracker") },
      addConnector: { status: 200, call: (x) => x.addConnector(h, { name: "Planner", url: "https://planner.example.invalid/mcp" }) },
      checkCensus: { status: 200, call: (x) => x.checkCensus(h) },
      census: { status: 200, call: (x) => x.census(h) },
      // No plugin's server is hidden, so there is nothing to choose.
      pickConnector: { status: 404, call: (x) => x.pickConnector(h, { server: "plugin:tickets:api", connector: "claude.ai Planner" }) },
      rejectServer: { status: 200, call: async (x) => x.rejectServer(t, "repo-tool", await decision()) },
      approveServer: { status: 200, call: async (x) => x.approveServer(t, "repo-tool", await decision()) },
      // No request is waiting.
      answerAsk: { status: 404, call: (x) => x.answerAsk(t, "no-such-ask", { action: "decline" }) },

      addMarketplace: { status: 200, call: (x) => x.addMarketplace(h, { source: STUB_MARKETPLACE, scope: "user" }) },
      updateMarketplace: { status: 200, call: (x) => x.updateMarketplace(h, "fixture-market") },
      installPlugin: { status: 200, call: (x) => x.installPlugin(h, { plugin: PLUGIN, scope: "user" }) },
      plugins: { status: 200, call: (x) => x.plugins(h) },
      pluginDetails: { status: 200, call: (x) => x.pluginDetails(h, PLUGIN) },
      updatePlugin: { status: 200, call: (x) => x.updatePlugin(h, PLUGIN, { scope: "user" }) },
      disablePlugin: { status: 200, call: (x) => x.disablePlugin(h, PLUGIN, { scope: "user" }) },
      enablePlugin: { status: 200, call: (x) => x.enablePlugin(h, PLUGIN, { scope: "user" }) },
      pluginOptions: { status: 200, call: (x) => x.pluginOptions(h, PLUGIN) },
      savePluginOptions: { status: 200, call: (x) => x.savePluginOptions(h, PLUGIN, { values: { region: "north" } }) },
      uninstallPlugin: { status: 200, call: (x) => x.uninstallPlugin(h, PLUGIN, { scope: "user" }) },
      removeMarketplace: { status: 200, call: (x) => x.removeMarketplace(h, "fixture-market") },

      createSkill: { status: 200, call: (x) => x.createSkill(h, { name: "made-here", description: "Made here", body: "Do it.", scope: "user" }) },
      skills: { status: 200, call: (x) => x.skills(h) },
      setSkillState: { status: 200, call: (x) => x.setSkillState(h, "made-here", { state: "off", scope: "user" }) },
      reloadSkills: { status: 200, call: (x) => x.reloadSkills(h) },
      previewSkillImport: {
        status: 200,
        call: async (x) => {
          state.previewId = ((await ended(await x.previewSkillImport(h, { path: skillFolder("brought") }))) as { previewId: string }).previewId;
        },
      },
      importSkills: { status: 200, call: (x) => x.importSkills(h, { previewId: state.previewId, scope: "user" }) },

      addRule: { status: 200, call: (x) => x.addRule(h, { ...RULE, scope: "user" }) },
      rules: { status: 200, call: (x) => x.rules(h) },
      removeRule: { status: 200, call: (x) => x.removeRule(h, { ...RULE, source: "user" }) },
      addFolder: { status: 200, call: (x) => x.addFolder(h, { folder: "/tmp/shared", scope: "user" }) },
      removeFolder: { status: 200, call: (x) => x.removeFolder(h, { folder: "/tmp/shared", scope: "user" }) },
      addHook: { status: 200, call: (x) => x.addHook(h, { ...HOOK, scope: "user" }) },
      hooks: { status: 200, call: (x) => x.hooks(h) },
      updateHook: { status: 200, call: (x) => x.updateHook(h, { source: "user", expect: HOOK, next: { ...HOOK, matcher: "Write" } }) },
      removeHook: {
        status: 200,
        call: async (x) => {
          // A settings change can answer with a job too.
          state.backupId = (await ended(await x.removeHook(h, { source: "user", expect: { ...HOOK, matcher: "Write" } }))).backupId!;
        },
      },
      undoSettings: { status: 200, call: (x) => x.undoSettings(h, { backupId: state.backupId }) },

      account: { status: 200, call: (x) => x.account(h) },
      accountSignIn: {
        status: 200,
        call: async (x) => {
          state.signInState = new URL((await x.accountSignIn(h)).manualUrl).searchParams.get("state")!;
        },
      },
      accountSignInCode: { status: 200, call: (x) => x.accountSignInCode(h, { code: `good-code#${state.signInState}` }) },
      reload: { status: 200, call: (x) => x.reload(h) },
      applyChanges: { status: 200, call: (x) => x.applyChanges(t, { mode: "now" }) },
      restartSession: { status: 200, call: (x) => x.restartSession(t) },
      // Past the policy and into the handler, which knows no such job.
      job: { status: 404, call: (x) => x.job(h, "no-such-job") },
    };

    test.each(Object.entries(ROWS))("%s", async (key, row) => {
      const calls = new Set<string>();
      const ext = new Proxy(client.claudeExt, { get: (target, name) => (calls.add(String(name)), target[name as Key]) });
      let status = 200;
      let message = "";
      try {
        await ended(await row.call(ext));
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        [status, message] = [e.status, e.message];
      }
      // No answer, an unknown credential, and desktop-only or a folder the CLI may not reach.
      expect([0, 401, 403], message).not.toContain(status);
      expect(status, message).toBe(row.status);
      expect([...calls]).toEqual([key]);
    }, 60_000);

    test("every key of the group has a row, and no row is for a key that is gone", () => {
      expect(Object.keys(ROWS).sort()).toEqual(Object.keys(client.claudeExt).sort());
    });
  });
});
