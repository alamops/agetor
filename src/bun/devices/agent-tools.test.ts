// What agents do on a phone, over stand-ins for the phone and for
// agent-device (docs/architecture/devices.md#agents). With real ones:
// real-agent.test.ts.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseBrowserShots, posterOf } from "../../shared/browser-tools.ts";
import { DEVICE_INSTRUCTIONS, deviceToolNames } from "../../shared/device-tools.ts";
import { newStep } from "../../shared/pipeline.ts";
import type { Task } from "../../shared/types.ts";
import { canPlantDevices, plantAgentDevice, plantAndroid } from "../../test-devices.ts";
import { canRunTests, plantTests } from "../../test-web-tests.ts";
import type { ToolAnswer } from "../agent-mcp.ts";
import { rmTestDataDir, snapshotTestEnv, snapshotTestTasks } from "../test-data-dir.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "AGETOR_XCRUN_BIN", "AGETOR_BROWSER_BIN", "AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_BIN", "AGETOR_SKIP_CLI_VERSION_FLOOR", "ANDROID_HOME", "ANDROID_SDK_ROOT", "ANDROID_USER_HOME", "ANDROID_AVD_HOME"]);
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-agent-devices-"));
Object.assign(process.env, { AGETOR_DATA_DIR: DATA_DIR, AGETOR_CLAUDE_DRIVER: "fake", AGETOR_CLAUDE_BIN: process.execPath, AGETOR_SKIP_CLI_VERSION_FLOOR: "1" });
delete process.env.ANDROID_AVD_HOME;
const phone = canPlantDevices ? plantAndroid(path.join(DATA_DIR, "planted")) : null;
if (phone) Object.assign(process.env, phone.env);

let db: typeof import("../db.ts");
let core: typeof import("../orchestrator.ts");
let cards: typeof import("../interactions.ts");
let tools: typeof import("./agent-tools.ts");
let tabs: typeof import("../browser/tabs.ts");
/** What was said to agent-device. */
let said: () => string[] = () => [];
let restoreHarnesses: () => void = () => {};
let dropTasks: () => void = () => {};
let task: Task;

const withPhone = test.skipIf(!phone);

async function working(title: string): Promise<Task> {
  const { FAKE_HELPER_HANG_MARKER } = await import("../agents.ts");
  const made = await core.createTask({ title, prompt: FAKE_HELPER_HANG_MARKER, agent: "claude-code", workdir: DATA_DIR, isolation: "none" });
  if (!("task" in made)) return expect.unreachable(made.error);
  const started = await core.startTask(made.task.id);
  if ("error" in started) throw new Error(started.error);
  return made.task;
}
const allOf = (speaker: Task, who = speaker) => tools.deviceTools({ speaker: db.tasks.get(speaker.id)!, who: db.tasks.get(who.id)!, owner: { kind: "task", id: who.id } });
const words = (a: ToolAnswer): string => (a.isError ? "ERROR " : "") + a.content.map((c) => (c.type === "text" ? c.text : `<${c.mimeType}>`)).join("\n");
const use = async (name: string, args: Record<string, unknown> = {}, speaker = task, who = speaker): Promise<string> => words(await allOf(speaker, who).find((t) => t.name === `device_${name}`)!.call(args));
const cardsOf = (of: Task) =>
  (db.db.query(`SELECT e.data FROM run_events e JOIN runs r ON r.id = e.run_id WHERE r.task_id = ? AND e.stream = 'status' ORDER BY e.id`).all(of.id) as { data: string }[]).flatMap((e) => parseBrowserShots(e.data) ?? []);
const since = async (work: () => Promise<string>): Promise<[string, string[]]> => {
  const before = said().length;
  return [await work(), said().slice(before)];
};

beforeAll(async () => {
  if (!phone) return;
  db = await import("../db.ts");
  restoreHarnesses = (await import("../test-harness-state.ts")).snapshotHarnessState();
  dropTasks = snapshotTestTasks(db.db);
  db.harnesses.setEnabled("claude-code", true);
  core = await import("../orchestrator.ts");
  cards = await import("../interactions.ts");
  tools = await import("./agent-tools.ts");
  tabs = await import("../browser/tabs.ts");
  task = await working("Shop");
}, 60_000);
afterAll(async () => {
  if (phone) {
    for (const t of db.tasks.list()) for (const r of db.runs.listForTask(t.id)) if (r.status === "running") await core.cancelRun(r.id);
    await (await import("./devices.ts")).stopDevices();
  }
  dropTasks();
  restoreHarnesses();
  restoreEnv();
  rmTestDataDir(DATA_DIR);
}, 60_000);

withPhone("the user is asked before a program is downloaded for it", async () => {
  // Not for a device alone, which is enough for an agent's shell.
  const bare = await use("open", { device: "Test Phone" });
  expect(bare).toStartWith("Device: Test Phone, Android 16\nFor commands in your shell its serial is emulator-5554, as in `ANDROID_SERIAL=emulator-5554`.\nIt is on.");
  expect(bare).toContain("need agent-device on this computer");
  expect(cards.listPendingForTask(task.id)).toEqual([]);
  const waiting = use("look");
  let asked: ReturnType<typeof cards.listPendingForTask>[number] | undefined;
  for (const end = Date.now() + 10_000; !(asked = cards.listPendingForTask(task.id).find((c) => c.kind === "fx_permission")); await Bun.sleep(20)) if (Date.now() > end) throw new Error("no card");
  expect(asked).toMatchObject({ toolCall: { title: "Download agent-device" } });
  cards.answerFxPermission(asked.id, { optionId: "reject" });
  expect(await waiting).toBe("ERROR Not done: the user does not want agent-device on this computer, which this needs. Go on without a device.");
  said = plantAgentDevice(path.join(DATA_DIR, "agent-device"), (await import("../db-path.ts")).dataDir).done;
}, 60_000);

withPhone("an agent installs an app, reads its screen, uses it and reads its log", async () => {
  const [first, commands] = await since(() => use("open", { device: "Test Phone", app: "build/shop.apk" }));
  expect(commands[0]).toBe(`install ${path.join(DATA_DIR, "build/shop.apk")}`);
  expect(commands[1]).toBe("open com.acme.shop --relaunch --no-snapshot");
  expect(first).toContain("Installed and opened com.acme.shop.");
  // What an app says is marked as its words. Neither the clock of the phone nor what only holds other parts is told.
  expect(first).toMatch(/--- BEGIN screen (\w+) ---\n- text-field "Name" \[e3\]\n- button "Pay \$54\.00" \[e4\]\n- text "Nothing paid yet" \[e5\]\n--- END screen \1 ---/);

  const [paid, steps] = await since(() => use("act", { steps: [{ do: "type", on: "e3", text: "Ana é" }, { do: "tap", on: "e4" }, { do: "wait", text: "Paid by Ana é" }] }));
  expect(paid).toContain("1. type e3: done\n2. tap e4: done\n3. wait: done");
  expect(paid).toContain('text-field "Name" = "Ana é"');
  // The name of the first is of that very answer. After it the part is looked for by its name in the code. What is typed is no argument.
  expect(steps.slice(0, 3)).toEqual([expect.stringMatching(/^fill @e3-s\d+ --text-stdin$/), 'press id="com.acme.shop:id/pay"', "wait text Paid by Ana é 10000"]);
  expect(await use("look", { what: ["log"] })).toContain("I/Shop: paid by Ana é");

  // A place is told in percent, and taken in pixels.
  const [, placed] = await since(() => use("act", { steps: [{ do: "tap", at: [50, 25] }, { do: "swipe", at: [50, 80], to: [50, 20] }] }));
  expect(placed.slice(0, 2)).toEqual(["press 360 400", "swipe 360 1280 360 320"]);
  expect(await use("act", { steps: [{ do: "set", dark: true, size: "large" }, { do: "turn" }] })).toContain("on its side");
  expect(phone!.done().join("\n")).toContain("uimode night yes");
  expect(await use("act", { steps: [{ do: "turn" }, { do: "set", dark: false, size: "normal" }] })).not.toContain("on its side");
}, 60_000);

withPhone("an agent that made a device itself opens it here by that name, and ends the one it had started in its shell", async () => {
  const { ANDROID_HOME, ANDROID_USER_HOME } = phone!.env;
  const { patience, runningAvds } = await import("./emulator.ts");
  const folder = path.join(ANDROID_USER_HOME, "avd", "Made_by_agent.avd");
  mkdirSync(folder);
  writeFileSync(path.join(folder, "config.ini"), readFileSync(path.join(ANDROID_USER_HOME, "avd", "Test_Phone.avd", "config.ini"), "utf8").replace(/^avd\.ini\.displayname.*\n/m, ""));
  writeFileSync(path.join(ANDROID_USER_HOME, "avd", "Made_by_agent.ini"), `path=${folder}\n`);
  const until = async (is: () => boolean) => {
    for (const end = Date.now() + 10_000; !is(); await Bun.sleep(20)) if (Date.now() > end) throw new Error("never");
  };
  const other = await working("Its own phone");
  const start = (...flags: string[]) => Bun.spawn([path.join(ANDROID_HOME, "emulator", "emulator"), "-avd", "Made_by_agent", ...flags], { stdio: ["ignore", "ignore", "ignore"], env: { ...process.env } });
  const { stopDevices } = await import("./devices.ts");
  // As Android Studio does it.
  let inShell = start("-grpc-use-jwt");
  try {
    await until(() => runningAvds().has("Made_by_agent"));
    const refused = await use("open", { device: "Made_by_agent" }, other);
    expect(refused).toStartWith("ERROR Not done: Made by agent runs already, started by Android Studio or from a shell");
    expect(refused).toContain("`adb -s emulator-5554 emu kill`");

    // Asked for while the other one still ends.
    setTimeout(() => inShell.kill(), 500);
    await Bun.sleep(300);
    await inShell.exited;
    const opened = await use("open", { device: "Made_by_agent" }, other);
    expect(opened).toContain("Device: Made by agent, Android 16\nFor commands in your shell its serial is emulator-5554");
    expect(await use("act", { steps: [{ do: "close" }] }, other)).toBe("1. close: done.");
    await stopDevices();
    await until(() => !runningAvds().has("Made_by_agent"));

    // One from a command line is shown as it is, and goes on when it is closed here.
    inShell = start();
    await until(() => runningAvds().has("Made_by_agent"));
    expect(await use("open", { device: "Made_by_agent" }, other)).toContain("its serial is emulator-5554");
    expect(await use("act", { steps: [{ do: "close" }] }, other)).toBe("1. close: done.");
    await stopDevices();
    expect(inShell.exitCode).toBeNull();

    // One that was killed says that it is there, and isn't.
    inShell.kill("SIGKILL");
    await inShell.exited;
    expect(runningAvds().has("Made_by_agent")).toBe(true);
    patience.leftMs = 500;
    expect(await use("open", { device: "Made_by_agent" }, other)).toContain("Device: Made by agent, Android 16");
  } finally {
    patience.leftMs = 10_000;
    inShell.kill();
    await inShell.exited;
    rmSync(path.join(ANDROID_USER_HOME, "avd", "Made_by_agent.ini"));
  }
}, 60_000);

withPhone("an agent is told what the user's limit means for it, and can close what didn't start", async () => {
  const { DEVICE_LIMIT_PREF } = await import("../../shared/device.ts");
  const { devicesInUse, stopDevices, useDevice } = await import("./devices.ts");
  await stopDevices();
  const other = await working("One too many");
  db.preferences.set(DEVICE_LIMIT_PREF, "1");
  const { leave } = await useDevice({ device: { id: "android:Test_Phone", fresh: true }, user: "somebody" });
  try {
    expect(await use("open", { device: "Test Phone" }, other)).toStartWith("ERROR Not done: the user allows one device at once, and no more can start now. Don't start one in your shell instead");
    expect(await use("act", { steps: [{ do: "close" }] }, other)).toBe("1. close: done.");
    expect(devicesInUse()).toBe(1);
  } finally {
    leave();
    db.preferences.set(DEVICE_LIMIT_PREF, "");
    await stopDevices();
  }
}, 60_000);

withPhone("the agent of a task is told when it connects to start devices with its tools", async () => {
  const { handlePipelineMcp } = await import("../pipeline-mcp.ts");
  const { taskTools } = await import("../crew/task-tools.ts");
  const hello = async () => {
    const answer = await handlePipelineMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, { stepTaskId: task.id }, { toolsOf: taskTools, requestDelegation: () => expect.unreachable(), helperStatus: () => expect.unreachable() });
    return ((await answer.json()) as { result: { instructions?: string } }).result.instructions;
  };
  expect(await hello()).toBe(DEVICE_INSTRUCTIONS);
  // Claude Code cuts what is longer.
  expect(DEVICE_INSTRUCTIONS.length).toBeLessThan(2000);
  // Google's tools without a device: the agent can make the first one.
  const home = process.env.ANDROID_USER_HOME;
  process.env.ANDROID_USER_HOME = path.join(DATA_DIR, "nobody");
  try {
    expect(await hello()).toBe(DEVICE_INSTRUCTIONS);
    expect(await use("open", { device: "android", fresh: true })).toContain("You can make one yourself, with `avdmanager create avd");
    process.env.ANDROID_HOME = path.join(DATA_DIR, "nothing");
    const { hasDevices } = await import("./devices.ts");
    if (!hasDevices()) expect(await hello()).toBeUndefined();
  } finally {
    process.env.ANDROID_USER_HOME = home;
    process.env.ANDROID_HOME = phone!.env.ANDROID_HOME;
  }
}, 60_000);

withPhone("an empty field is found by its hint, as the agent was shown it", async () => {
  await use("open", { app: "com.acme.shop" });
  const [typed, steps] = await since(() => use("act", { steps: [{ do: "type", on: "Name", text: "" }, { do: "type", on: "Name", text: "Ben" }] }));
  expect(typed).toContain("1. type Name: done\n2. type Name: done");
  expect(steps).toContainEqual(expect.stringMatching(/^fill @e3-s\d+ --text-stdin$/));
}, 60_000);

withPhone("a tap that was refused before it was done is tried again", async () => {
  await use("open", { app: "com.acme.shop" });
  for (const [name, presses] of [["Under", 2], ["Early", 3]] as const) {
    const [paid, steps] = await since(() => use("act", { steps: [{ do: "type", on: "Name", text: name }, { do: "tap", on: "Pay $54.00" }, { do: "wait", text: `Paid by ${name}` }] }));
    expect(paid).toContain("2. tap Pay $54.00: done\n3. wait: done");
    expect(steps.filter((s) => s.startsWith("press "))).toHaveLength(presses);
  }
}, 60_000);

withPhone("what can't be done is said, and what comes after it is not begun", async () => {
  const failed = await use("act", { steps: [{ do: "tap", on: "Refund" }, { do: "tap", on: "Pay $54.00" }] });
  expect(failed).toMatch(/^ERROR 1\. tap Refund: failed, Selector did not match[^\n]*\.\nSteps 2 to 2 were not done/);
  expect(await use("act", { steps: [{ do: "tap", on: "e99" }] })).toContain("there is no e99 in what you saw last");
  expect(await use("act", { steps: [{ do: "fly" }] })).toBe("ERROR Not done: step 1 has no known do.");
  expect(await use("act", { steps: [{ do: "tap" }] })).toContain("needs on, or at");
  expect(await use("open", { app: "com.acme.nothing" })).toContain("com.acme.nothing is not installed");
  expect(await use("open", { link: "file:///etc/passwd" })).toContain("no file of this computer");
  expect(await use("look", { device: "Pixel 99" })).toContain("Pixel 99 is not open. Open is Test Phone, Android 16");
  expect(await use("open", { device: "Pixel 99" })).toContain('there is no device Pixel 99. There are "Broken Phone" (Android 14), "Test Phone" (Android 16)');
}, 60_000);

withPhone("pictures and a video are shown to the user", async () => {
  const before = cardsOf(task).length;
  const both = await use("look", { themes: ["light", "dark"], label: "The shop" });
  expect(both.match(/<image\/png>/g)).toHaveLength(2);
  const [shop] = cardsOf(task).slice(before);
  expect(shop).toMatchObject({ label: "The shop", url: "Test Phone, Android 16", shots: [{ as: "Light", width: 360, height: 800 }, { as: "Dark" }] });

  expect(await use("record", { do: "stop" })).toContain("is not being filmed");
  expect(await use("record", { do: "start", label: "Paying" })).toContain("Test Phone is being filmed");
  expect(await use("record", { do: "start", label: "Again" })).toContain("already being filmed");
  expect(await use("record", { do: "stop" })).toMatch(/^The video is 3 s long, in \/.*\.mp4\. The user sees it/);
  const video = cardsOf(task).at(-1)!;
  expect(video).toMatchObject({ label: "Paying", shots: [{ width: 720, height: 1600, seconds: 3 }] });
  expect(existsSync(posterOf(video.shots[0]!.path))).toBe(true);
  // An earlier picture beside a new one.
  expect(await use("look", { what: ["picture"], before: [shop!.shots[0]!.path] })).toContain("<image/png>");
  expect(cardsOf(task).at(-1)!.shots[0]!.before).toBe(shop!.shots[0]!.path);
  expect(await use("look", { what: ["picture"], before: ["/etc/passwd"] })).toStartWith("ERROR");
}, 60_000);

withPhone("two tasks don't share a device", async () => {
  const other = await working("Other");
  const got = await use("open", { device: "Test Phone", app: "com.acme.shop" }, other);
  expect(got).toStartWith("Another task uses the Test Phone, so this is a fresh one of the same kind, with nothing on it.");
  expect(await use("act", { steps: [{ do: "close" }] }, other)).toBe("1. close: done.");
  expect(await tabs.agentDevices({ kind: "task", id: other.id })).toEqual([]);
  expect((await tabs.agentDevices({ kind: "task", id: task.id })).at(-1)!.device).toEqual(expect.objectContaining({ name: "Test Phone" }));
}, 60_000);

test.skipIf(!phone || !canRunTests())("the project's tests run on the phone of the task", async () => {
  const dir = mkdtempSync(path.join(DATA_DIR, "tests-"));
  plantTests(dir, "", "android");
  const { startTests, stopTests, testsOf } = await import("../browser/test-run.ts");
  const made = await core.createTask({ title: "Tested", prompt: "x", agent: "claude-code", workdir: dir, isolation: "none" });
  const of = "task" in made ? made.task : expect.unreachable(made.error);
  // One that is open is taken.
  const device = (await tabs.openAgentDevice({ kind: "task", id: of.id }, { id: "android:Test_Phone", name: "Test Phone", os: "Android 16", fresh: true }))!;
  await (await startTests(of, { config: "e2e.config.mjs", only: null })).over;
  const { results, last } = await testsOf(of);
  expect(last).toMatchObject({ problem: null, stopped: false });
  const { running } = await device.open();
  expect(results.map((r) => [r.status, r.device, r.steps[0]!.label])).toEqual([["passed", "Fresh Test Phone, Android 16", `open on ${running.name}`], ["failed", "Fresh Test Phone, Android 16", `open on ${running.name}`]]);
  for (const { video } of results) {
    expect(video).toMatchObject({ width: 720, height: 1600, seconds: 2 });
    expect(new Uint8Array(await Bun.file(posterOf(video!.path)).arrayBuffer()).slice(1, 4)).toEqual(new Uint8Array([80, 78, 71]));
  }

  // An agent does something there: they wait, and can be stopped while they do.
  const { inTurn } = await import("../browser/agent-common.ts");
  let done = () => {};
  void inTurn(device.id, () => new Promise<void>((resolve) => (done = resolve)));
  const { over } = await startTests(of, { config: "e2e.config.mjs", only: null });
  await Bun.sleep(500);
  await stopTests(of.id);
  await over;
  expect(await testsOf(of)).toMatchObject({ running: null, results, last: { stopped: true } });
  done();
  device.close();
}, 60_000);

withPhone("a step comments on a part of an app, and the next one is told", async () => {
  const graph = { steps: [newStep({ id: "review", name: "Review", agentProfileId: "p" }), newStep({ id: "blind", browserOff: true })], edges: [], startStepId: "review" };
  const step = { ...db.tasks.get(task.id)!, id: crypto.randomUUID(), pipelineParentId: task.id, pipelineStepId: "review" };
  db.tasks.insert(step);
  db.tasks.setPipelineRun(task.id, { pipelineId: "x", pipelineName: "x", snapshot: { graph, maxSteps: 5, profiles: {}, capturedAt: 1 }, status: "running", active: [{ stepId: "review", taskId: step.id, seq: 1 }], joins: {}, blocked: [], history: [], stepCount: 1, startedAt: 1, endedAt: null } as never);
  expect(allOf(task).map((t) => t.name)).toEqual(deviceToolNames(false));
  expect(allOf(step, task).map((t) => t.name)).toEqual(deviceToolNames(true));
  // It is the task's device, so what is on it is seen without opening one.
  expect(await use("look", {}, step, task)).toContain('button "Pay $54.00" [e4]');
  expect(await use("comment", { on: "e99", text: "x" }, step, task)).toContain("there is no e99");
  expect(await use("comment", { on: "e4", text: "Say what for." }, step, task)).toMatch(/^Left on button "Pay \$54\.00"\. The step after yours/);
  const [pin] = db.browser.commentsOf(task.id, 0);
  expect(pin).toMatchObject({ text: "Say what for.", place: { app: "com.acme.shop", device: "Test Phone, Android 16", lines: ["Name in the code: com.acme.shop:id/pay", "Kind: android.widget.Button", "Box: 200x100 at 50,100"] } });

  const { taskServerOf } = await import("../crew/task-server.ts");
  const without = process.env.AGETOR_BROWSER_BIN;
  delete process.env.AGETOR_BROWSER_BIN;
  try {
    expect((await taskServerOf(db.tasks.get(step.id)!))?.server.tools).toEqual(deviceToolNames(true));
    expect(await taskServerOf({ ...db.tasks.get(step.id)!, pipelineStepId: "blind" })).toBeNull();
    db.preferences.set("agentBrowser", "off");
    expect(await taskServerOf(db.tasks.get(step.id)!)).toBeNull();
  } finally {
    db.preferences.set("agentBrowser", "on");
    if (without) process.env.AGETOR_BROWSER_BIN = without;
  }
}, 60_000);
