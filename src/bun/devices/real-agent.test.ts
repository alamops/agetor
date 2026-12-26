// What an agent does on a real device, with an app that was built for it, and
// the end-to-end tests of that app.
// Only where one is named (.github/workflows/devices.yml):
//
//   AGETOR_REAL_AGENT=Trial AGETOR_REAL_APP=/tmp/app/shop.apk bun test src/bun/devices/real-agent.test.ts --timeout 1500000

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseBrowserShots, posterOf } from "../../shared/browser-tools.ts";
import type { Task } from "../../shared/types.ts";
import type { ToolAnswer } from "../agent-mcp.ts";
import { settled } from "../fixtures/devices/settled.ts";
import { rmTestDataDir, snapshotTestEnv, snapshotTestTasks } from "../test-data-dir.ts";

/** The name of a device. */
const device = process.env.AGETOR_REAL_AGENT;
const app = process.env.AGETOR_REAL_APP;
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_BIN", "AGETOR_SKIP_CLI_VERSION_FLOOR"]);
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-real-agent-"));
Object.assign(process.env, { AGETOR_DATA_DIR: DATA_DIR, AGETOR_CLAUDE_DRIVER: "fake", AGETOR_CLAUDE_BIN: process.execPath, AGETOR_SKIP_CLI_VERSION_FLOOR: "1" });

let db: typeof import("../db.ts");
let tools: typeof import("./agent-tools.ts");
let dropTasks: () => void;
let restoreHarnesses: () => void;
let task: Task;

beforeAll(async () => {
  if (!device) return;
  db = await import("../db.ts");
  restoreHarnesses = (await import("../test-harness-state.ts")).snapshotHarnessState();
  dropTasks = snapshotTestTasks(db.db);
  db.harnesses.setEnabled("claude-code", true);
  const core = await import("../orchestrator.ts");
  tools = await import("./agent-tools.ts");
  const { FAKE_HELPER_HANG_MARKER } = await import("../agents.ts");
  // Its turn goes on, as that of an agent that uses the tools does.
  const made = await core.createTask({ title: "Shop", prompt: FAKE_HELPER_HANG_MARKER, agent: "claude-code", workdir: DATA_DIR, isolation: "none" });
  task = "task" in made ? made.task : expect.unreachable(made.error);
  const started = await core.startTask(task.id);
  if ("error" in started) throw new Error(started.error);
}, 60_000);
afterAll(async () => {
  if (device) {
    await (await import("../orchestrator.ts")).cancelRun(db.runs.listForTask(task.id)[0]!.id);
    await (await import("./devices.ts")).stopDevices();
    restoreHarnesses();
    dropTasks();
  }
  restoreEnv();
  rmTestDataDir(DATA_DIR);
}, 60_000);

/** Wait until an Android device has nothing else to do any more. */
async function rested(): Promise<void> {
  const avd = (await import("./android-sdk.ts")).listAvds().find((a) => a.name === device);
  if (avd) console.log("its load", await settled((await (await import("./emulator.ts")).emulatorOf(avd)).shell));
}

test.skipIf(!device)("an agent installs an app, uses it, and shows pictures and a video of it", async () => {
  const t0 = Date.now();
  const say = (...what: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)} s]`, ...what);
  const { downloadTool, toolDownload } = await import("./tools.ts");
  for (const tool of ["agent-device", "serve-sim"] as const) expect([await downloadTool(tool, () => {}), toolDownload().failed]).toEqual([true, null]);
  const words = (a: ToolAnswer): string => (a.isError ? "ERROR " : "") + a.content.map((c) => (c.type === "text" ? c.text : `<${c.mimeType}, ${Math.round(c.data.length / 1365)} KB>`)).join("\n");
  const use = async (name: string, args: Record<string, unknown> = {}): Promise<string> => {
    const tool = tools.deviceTools({ speaker: db.tasks.get(task.id)!, who: db.tasks.get(task.id)!, owner: { kind: "task", id: task.id } }).find((t) => t.name === `device_${name}`)!;
    for (;;) {
      const said = words(await tool.call(args));
      say(name, JSON.stringify(args), "\n", said);
      if (!said.startsWith("Not done yet")) return said;
    }
  };
  /** All of them, also where the device is too slow for one call: what was not begun is asked for again, as the answer says. */
  const act = async (steps: { do: string; [more: string]: unknown }[]): Promise<string> => {
    const said = await use("act", { steps });
    const next = Number(/so steps (\d+) to \d+ were not begun/.exec(said)?.[1] ?? 0);
    return next > 1 ? `${said}\n${await act(steps.slice(next - 1))}` : said;
  };

  expect(await use("open", { device, app })).toContain("com.acme.shop");
  await rested();
  const paid = await act([{ do: "type", on: "Name", text: "Ana é" }, { do: "key", key: app!.endsWith(".apk") ? "hide" : "enter" }, { do: "tap", on: "Pay $54.00" }, { do: "wait", text: "Paid by Ana é" }]);
  expect(paid).toContain(". wait: done");
  expect(paid).toMatch(/"Paid by Ana é"/);
  // Something that isn't there is said.
  expect(await use("act", { steps: [{ do: "tap", on: "Refund" }] })).toMatch(/^ERROR 1\. tap Refund: failed/);
  expect(await use("look", { what: ["screen", "log"] })).toContain("paid by Ana");
  const both = await use("look", { themes: ["light", "dark"], label: "The shop" });
  expect(both.match(/image\/png/g)).toHaveLength(2);

  // The process that holds the device ends when nobody needs it for some minutes.
  await (await import("./agent-device.ts")).stopAgentDevice();
  await use("record", { do: "start", label: "Paying" });
  expect(await act([{ do: "restart" }, { do: "wait", text: "Nothing paid yet" }, { do: "tap", on: "Pay $54.00" }])).toContain(". tap Pay $54.00: done");
  expect(await use("record", { do: "stop" })).toContain("The video is");
  const statuses = db.db.query(`SELECT e.data FROM run_events e JOIN runs r ON r.id = e.run_id WHERE r.task_id = ? AND e.stream = 'status' ORDER BY e.id`).all(task.id) as { data: string }[];
  const shown = statuses.flatMap((s) => parseBrowserShots(s.data) ?? []);
  say(shown);
  expect(shown.map((s) => [s.label, s.shots.length])).toEqual([["The shop", 2], ["Paying", 1]]);

  const rest = await act([{ do: "home" }, { do: "restart" }, { do: "turn" }, { do: "tap", on: "Pay $54.00" }, { do: "turn" }, { do: "swipe", at: [50, 80], to: [50, 40] }, { do: "tap", at: [50, 50] }, { do: "set", size: "large" }, { do: "scroll", to: "down" }]);
  expect(rest).not.toContain("failed");
  expect(rest).toContain(". scroll to down: done");
  // The framework of the next test gives an app two seconds to leave the screen. A device nobody uses any more ends after a minute.
  await rested();
  expect(await use("act", { steps: [{ do: "close" }] })).toContain("close: done");
}, 1_500_000);

test.skipIf(!device)("a project's end-to-end tests run on the phone of the task, with their videos", async () => {
  const dir = path.join(DATA_DIR, "project");
  const of = { ...db.tasks.get(task.id)!, workdir: dir };
  const platform = app!.endsWith(".apk") ? "android" : "ios";
  await Bun.write(path.join(dir, "package.json"), JSON.stringify({ name: "shop", type: "module", devDependencies: { e2e: "0.26.1", "@e2e-dev/mobile": "0.13.1", "@e2e-dev/core": "0.26.1" } }));
  await Bun.write(path.join(dir, ".gitignore"), "node_modules\n");
  await Bun.write(path.join(dir, "e2e.config.ts"), `import { mobile } from "@e2e-dev/mobile";
export default {
  actionTimeout: 120_000, assertionTimeout: 60_000, launchTimeout: 300_000, cleanupTimeout: 300_000, timeout: 600_000,
  targets: [{ name: "phone", engine: mobile({ platform: "${platform}" }), app: { bundleId: "com.acme.shop" } }],
};
`);
  await Bun.write(path.join(dir, "tests", "pay.e2e.ts"), `import { expect, test } from "e2e";
test("pays", async ({ app, screen }) => {
  await app.open();
  await screen.getByRole("button", "Pay $54.00").tap();
  await expect(screen.getByText(/^Paid by/)).toBeVisible();
});
test("pays it back", async ({ app, screen }) => {
  await app.open();
  await expect(screen.getByText("Paid back")).toBeVisible({ timeout: 2000 });
});
`);
  for (const command of [["git", "init", "-q"], [process.execPath, "install"]]) expect(Bun.spawnSync(command, { cwd: dir, stdout: "inherit", stderr: "inherit" }).exitCode).toBe(0);
  const { runningTests, startTests, testsOf } = await import("../browser/test-run.ts");
  const { over } = await startTests(of, { config: "e2e.config.ts", only: null });
  const watch = setInterval(() => console.log(runningTests(of.id)?.run), 20_000);
  await over;
  clearInterval(watch);
  const { results, last } = await testsOf(of);
  console.log(JSON.stringify({ last, results }, null, 1));
  expect(results.map((r) => [r.title.at(-1), r.status])).toEqual([["pays", "passed"], ["pays it back", "failed"]]);
  for (const r of results) {
    expect(r.device).toStartWith(device!);
    expect(r.video!.seconds).toBeGreaterThan(0);
    expect(await Bun.file(posterOf(r.video!.path)).exists()).toBe(true);
  }
  expect(results[1]!.picture).not.toBeNull();
}, 1_500_000);
