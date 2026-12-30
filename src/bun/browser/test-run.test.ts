// The end-to-end tests of a project, run in a real Chrome by a stand-in for
// the `e2e` command (docs/architecture/browser.md#tests-of-the-project).

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type BrowserTab, TEST_PROFILE } from "../../shared/browser.ts";
import { BROWSER_TOOLS, parseBrowserShots, posterOf } from "../../shared/browser-tools.ts";
import type { Task } from "../../shared/types.ts";
import type { TaskWebTests, WebTestAsk } from "../../shared/web-tests.ts";
import { canRunTests, plantTests, SHOP } from "../../test-web-tests.ts";
import { rmTestDataDir, snapshotTestEnv, snapshotTestTasks } from "../test-data-dir.ts";
import { doneLine, readReport } from "./test-report.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "AGETOR_BROWSER_BIN", "AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_BIN"]);
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-web-tests-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
const found = (await import("./find.ts")).findBrowser();
Object.assign(process.env, { AGETOR_CLAUDE_DRIVER: "fake", AGETOR_CLAUDE_BIN: "/bin/echo", ...(found ? { AGETOR_BROWSER_BIN: found.bin } : {}) });

// The first file of a `bun test` process chose it.
const { dataDir } = await import("../db-path.ts");
const CONFIG = "e2e.config.mjs";
const FILE = "tests/cart.e2e.mjs";
const all: WebTestAsk = { config: CONFIG, only: null };

let site: ReturnType<typeof Bun.serve>;
let db: typeof import("../db.ts");
let core: typeof import("../orchestrator.ts");
let tests: typeof import("./test-run.ts");
let tabs: typeof import("./tabs.ts");
let tools: typeof import("./agent-tools.ts");
let restoreHarnesses: () => void;
let dropTasks: () => void;

const running = test.skipIf(!canRunTests() || (found === null && !process.env.CI));

/** A task in a folder of its own, with the two tests. */
async function shop(name: string): Promise<Task> {
  const dir = mkdtempSync(path.join(DATA_DIR, `${name}-`));
  plantTests(dir, `http://localhost:${site.port}`);
  const made = await core.createTask({ title: name, prompt: "Look at it", agent: "claude-code", workdir: dir, isolation: "none" });
  return "task" in made ? made.task : expect.unreachable(made.error);
}
const until = async (what: string, is: () => boolean | Promise<boolean>): Promise<void> => {
  for (const end = Date.now() + 20_000; !(await is()); await Bun.sleep(20)) if (Date.now() > end) throw new Error(`in vain: ${what}`);
};
const run = async (task: Task, ask = all): Promise<TaskWebTests> => {
  await (await tests.startTests(task, ask)).over;
  return tests.testsOf(task);
};
const kept = (task: Task): string[] => readdirSync(path.join(dataDir, "browser", "pictures", task.id)).filter((n) => n.startsWith("test-")).sort();

beforeAll(async () => {
  site = Bun.serve({
    port: 0,
    fetch: (req) => {
      const html = SHOP[new URL(req.url).pathname];
      return html ? new Response(html, { headers: { "content-type": "text/html" } }) : new Response("nothing", { status: 404 });
    },
  });
  db = await import("../db.ts");
  restoreHarnesses = (await import("../test-harness-state.ts")).snapshotHarnessState();
  dropTasks = snapshotTestTasks(db.db);
  db.harnesses.setEnabled("claude-code", true);
  core = await import("../orchestrator.ts");
  tests = await import("./test-run.ts");
  tabs = await import("./tabs.ts");
  tools = await import("./agent-tools.ts");
});
afterAll(async () => {
  tests.stopAllTests();
  await (await import("./browsers.ts")).stopBrowser();
  void site.stop(true);
  restoreHarnesses();
  dropTasks();
  restoreEnv();
  rmTestDataDir(DATA_DIR);
});

running("a task has the tests of its folder, and a run says of each what came of it, with a picture and a video", async () => {
  const task = await shop("shop");
  const before = await tests.testsOf(task);
  expect(before).toEqual({ suites: [{ config: CONFIG, tests: [{ file: FILE, line: 3, title: "adds an item" }, { file: FILE, line: 6, title: "shows the discount" }] }], results: [], running: null, last: null });

  // Somebody has the browser of the task open meanwhile.
  let shown: BrowserTab[] = [];
  let frames = 0;
  const seen: BrowserTab[] = [];
  const panel = await tabs.openPanel({ kind: "task", id: task.id }, {
    send: (m) => {
      if (m.t === "tabs") {
        shown = m.tabs;
        seen.push(...m.tabs);
      } else if (m.t === "shown") panel.receive({ t: "show", tab: m.tab, width: 900, height: 700, scale: 1 });
    },
    sendFrame: () => {
      frames++;
      queueMicrotask(() => panel.receive({ t: "drawn" }));
    },
  });
  const after = await run(task);
  await until("its tab goes", () => shown.every((t) => t.profile !== TEST_PROFILE));
  panel.close();
  expect(frames).toBeGreaterThan(0);
  expect(seen.some((t) => t.profile === TEST_PROFILE && t.url.endsWith("/sale"))).toBe(true);

  expect(after.running).toBeNull();
  expect(after.last).toMatchObject({ config: CONFIG, by: null, stopped: false, problem: null });
  const [good, bad] = after.results;
  expect(good).toMatchObject({ file: FILE, line: 3, title: ["cart", "adds an item"], status: "passed", error: null, picture: null });
  expect(good!.steps.map((s) => s.label)).toEqual(["open /", "tap getByRole('button', { name: 'Add to cart' })", "expect getByText('Added') to be visible"]);
  expect(bad).toMatchObject({
    line: 6, status: "failed", error: { message: "Expected getByText('Discount') to be visible", file: FILE, line: 7 },
    url: `http://localhost:${site.port}/sale`, size: { width: 800, height: 600 }, picture: { width: 800, height: 600 },
  });
  expect(readFileSync(bad!.picture!.path).readUInt32BE(0)).toBe(0x89504e47);
  for (const { video } of after.results) {
    expect(readFileSync(video!.path).toString("latin1", 4, 8)).toBe("ftyp");
    expect(existsSync(posterOf(video!.path))).toBe(true);
    expect(video!.seconds).toBeGreaterThan(0);
  }
  // Nothing of it is left on the disk or in the project.
  expect(readdirSync(path.join(dataDir, "browser", "tests"))).toEqual([]);
  expect(Bun.spawnSync(["git", "status", "--porcelain"], { cwd: task.workdir }).stdout.toString()).not.toContain(".e2e");

  // One of them again: the other keeps what it had, and files nobody needs any more go.
  const files = kept(task);
  const again = await run(task, { config: CONFIG, only: [{ file: FILE, line: 6 }] });
  expect(again.results.map((r) => [r.line, r.status])).toEqual([[3, "passed"], [6, "failed"]]);
  expect(again.results[0]).toEqual(good!);
  expect(again.results[1]!.at).toBeGreaterThan(bad!.at);
  expect(kept(task)).toHaveLength(files.length);
  expect(kept(task)).not.toContain(path.basename(bad!.picture!.path));
}, 60_000);

running("a run can be stopped, there is one at a time, and one that never got to its tests says why", async () => {
  const task = await shop("stop");
  const slow = path.join(task.workdir, "__SLOW__");
  writeFileSync(slow, "");
  const { over } = await tests.startTests(task, all);
  expect((await tests.testsOf(task)).running).toMatchObject({ config: CONFIG, by: null, done: [] });
  await expect(tests.startTests(task, all)).rejects.toThrow("Tests are running here already.");
  await Bun.sleep(300);
  await tests.stopTests(task.id);
  await over;
  expect(await tests.testsOf(task)).toMatchObject({ running: null, results: [], last: { stopped: true, problem: null } });
  rmSync(slow);

  // Deleting the task leaves nothing.
  writeFileSync(slow, "");
  await tests.startTests(task, all);
  await tests.stopTests(task.id, { drop: true });
  expect((await tests.testsOf(task)).last).toMatchObject({ stopped: true });
  expect(tests.runningTests(task.id)).toBeNull();
  rmSync(slow);

  writeFileSync(path.join(task.workdir, CONFIG), "throw new Error('the config is broken');\n");
  const broken = await run(task);
  expect(broken.last!.problem).toContain("the config is broken");
  expect(broken.results).toEqual([]);

  await expect(tests.startTests(task, { config: "other/e2e.config.ts", only: null })).rejects.toThrow("There is no other/e2e.config.ts in this task's folder.");
  await expect(tests.startTests(task, { config: CONFIG, only: [{ file: "../x" }] })).rejects.toThrow("There is no test file ../x.");
  rmSync(path.join(task.workdir, "node_modules"), { recursive: true });
  await expect(tests.startTests(task, all)).rejects.toThrow("not installed");
}, 60_000);

// In CI a Chrome that had not started when the run was stopped did not answer at all.
test.skipIf(!canRunTests() || process.platform === "win32")("a run that is stopped has no problem, even where its browser never started", async () => {
  const task = await shop("stop-early");
  const chrome = process.env.AGETOR_BROWSER_BIN;
  const broken = path.join(DATA_DIR, "no-chrome");
  writeFileSync(broken, "#!/bin/sh\nsleep 1\nexit 1\n", { mode: 0o755 });
  await (await import("./browsers.ts")).stopBrowser();
  process.env.AGETOR_BROWSER_BIN = broken;
  try {
    const { over } = await tests.startTests(task, all);
    await Bun.sleep(300);
    await tests.stopTests(task.id);
    await over;
    expect((await tests.testsOf(task)).last).toMatchObject({ stopped: true, problem: null });
    expect((await run(task)).last).toMatchObject({ stopped: false, problem: expect.stringContaining("start") });
  } finally {
    if (chrome === undefined) delete process.env.AGETOR_BROWSER_BIN;
    else process.env.AGETOR_BROWSER_BIN = chrome;
  }
}, 60_000);

running("a run is over when its program is, whatever it left behind", async () => {
  const task = await shop("leaves");
  writeFileSync(path.join(task.workdir, "__LEAVES__"), "");
  const began = Date.now();
  const after = await run(task);
  expect(after.results.map((r) => r.status)).toEqual(["passed", "failed"]);
  expect(Date.now() - began).toBeLessThan(25_000);
}, 60_000);

running("packages that are those of another folder get no files", async () => {
  const task = await shop("linked");
  const elsewhere = path.join(DATA_DIR, "packages");
  renameSync(path.join(task.workdir, "node_modules"), elsewhere);
  symlinkSync(elsewhere, path.join(task.workdir, "node_modules"));
  const after = await run(task, { config: CONFIG, only: [{ file: FILE }] });
  expect(after.last!.problem).toBeNull();
  expect(after.results.map((r) => r.picture !== null)).toEqual([false, true]);
  expect(existsSync(path.join(elsewhere, ".cache"))).toBe(false);
}, 60_000);

running("an agent runs them, and its conversation shows those that failed", async () => {
  const task = await shop("agent");
  await core.startTask(task.id);
  await until("the task ran", () => db.tasks.get(task.id)!.column === "review");
  const speaker = db.tasks.get(task.id)!;
  const agent = { speaker, who: speaker, owner: { kind: "task", id: task.id } as const };
  const name = BROWSER_TOOLS.test.name;
  expect(tools.browserTools(agent).some((t) => t.name === name)).toBe(false);
  const use = async (args: Record<string, unknown>) => {
    const { content, isError } = await tools.browserTools({ ...agent, tests: true }).find((t) => t.name === name)!.call(args);
    return (isError ? "ERROR " : "") + content.map((c) => (c.type === "text" ? c.text : "")).join("");
  };
  expect(await use({ failed: true })).toContain("no test failed when they last ran");
  expect(await use({ line: 3 })).toContain("line must be a line of file");
  const said = await use({});
  expect(said).toContain("1 passed, 1 failed, in ");
  expect(said).toContain(`cart > shows the discount (web), ${FILE}:6: failed\nStep: expect getByText('Discount') to be visible\nExpected getByText('Discount') to be visible\nat ${FILE}:7\nOn the page http://localhost:${site.port}/sale\nPicture: `);
  expect((await tests.testsOf(task)).last!.by).toBe(task.title);

  const [shots] = (db.db.query("SELECT e.data FROM run_events e JOIN runs r ON r.id = e.run_id WHERE r.task_id = ? AND e.stream = 'status'").all(task.id) as { data: string }[]).flatMap((r) => parseBrowserShots(r.data) ?? []);
  expect(shots).toMatchObject({ label: "Ran 2 tests: 1 passed, 1 failed", url: CONFIG, tests: true, shots: [{ as: "shows the discount", width: 800, height: 600 }, { as: "shows the discount" }] });
  expect(await use({ failed: true })).toStartWith("0 passed, 1 failed");
  // The card keeps its own.
  for (const s of shots!.shots) expect(existsSync(s.path)).toBe(true);

  const { over } = await tests.startTests(speaker, all);
  expect(await use({})).toContain("the user is running tests here now");
  await over;
}, 60_000);

test("only what a report says as expected counts", () => {
  const read = (run: unknown) => readReport(`a test printed this\n${JSON.stringify({ run })}`, (f) => `web/${f}`);
  expect(readReport("Error: no", (f) => f)).toBeNull();
  expect(read({ results: "none", errors: [{ message: "No tests found" }] })).toEqual({ results: [], problem: "No tests found" });
  const attempt = { startedAt: "2026-01-01T00:00:00.000Z", durationMs: 5, steps: [{ kind: "step", label: "pay", status: "failed" }] };
  const one = { id: "a", testId: "t", file: "x.e2e.ts", titlePath: ["pays"], targetId: "web", status: "failed", source: { line: 4 }, attempts: [{ ...attempt, durationMs: 1 }, attempt] };
  expect(read({ results: [one, { ...one, status: "exploded" }, { ...one, titlePath: [] }, null] })!.results).toEqual([
    { from: Date.UTC(2026, 0, 1), to: Date.UTC(2026, 0, 1) + 5, picture: null, video: null, platform: "", result: { id: "a", file: "web/x.e2e.ts", line: 4, title: ["pays"], target: "web", status: "failed", at: Date.UTC(2026, 0, 1), ms: 5, steps: [{ label: "pay", ok: false, ms: 0 }], error: null, url: null, size: null } },
  ]);
  // One of a serial group has its tries, and the picture, under the group.
  const { attempts: _, ...member } = one;
  const group = { id: "g", attempts: [{ members: [{ ...attempt, testId: "t" }], artifacts: [{ id: "s", kind: "screenshot", mediaType: "image/png", path: "s.png" }] }] };
  expect(read({ results: [{ ...member, serialGroupId: "g" }], serialGroups: [group] })!.results[0]).toMatchObject({ picture: "s.png", result: { ms: 5 } });
});

test("which phones a config leaves open", () => {
  const config = (engines: string) => `import { mobile } from "@e2e-dev/mobile";\n${engines}`;
  expect(tests.phonesIn(config(`const iphone = mobile({ platform: 'ios' });\nconst pixel = mobile({\n  platform: "android",\n  snapshot: "full" });`))).toEqual(["ios", "android"]);
  expect(tests.phonesIn(config(`mobile({ platform: "ios", device: "iPhone 17" }); mobile({ platform: "android" }); mobile({ platform: "android" })`))).toEqual(["android"]);
  expect(tests.phonesIn(`mobile({ platform: "ios" })`)).toEqual([]);
});

test("the lines of the list", () => {
  expect(doneLine("  ✓ |web| tests/cart.e2e.ts > cart > adds an item 541ms")).toEqual({ file: "tests/cart.e2e.ts", title: "adds an item", ok: true });
  expect(doneLine("  × |web| tests/cart.e2e.ts > pays (retry 1) 1.2s")).toEqual({ file: "tests/cart.e2e.ts", title: "pays", ok: false });
  expect(doneLine("Running 2 tests")).toBeNull();
});
