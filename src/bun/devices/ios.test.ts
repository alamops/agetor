// An iPhone in a tab, over stand-ins for Xcode and serve-sim.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Looker, until } from "../../test-device-looker.ts";
import { BROKEN_IPHONE, canPlantDevices, plantIos, TEST_IPHONE } from "../../test-devices.ts";
import { rmTestDataDir, snapshotTestEnv } from "../test-data-dir.ts";
import { onUprightGlass } from "./glass.ts";
import { strokesOf } from "./hid.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "AGETOR_XCRUN_BIN", "ANDROID_HOME", "ANDROID_SDK_ROOT", "ANDROID_USER_HOME", "ANDROID_AVD_HOME"]);
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-ios-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
const phone = canPlantDevices ? plantIos(path.join(DATA_DIR, "planted")) : null;
if (phone) Object.assign(process.env, phone.env);

let tabs: typeof import("../browser/tabs.ts");
let devices: typeof import("./devices.ts");
let tools: typeof import("./tools.ts");
let simctl: typeof import("./simctl.ts");
let serveSim: typeof import("./serve-sim.ts");

beforeAll(async () => {
  tabs = await import("../browser/tabs.ts");
  devices = await import("./devices.ts");
  tools = await import("./tools.ts");
  simctl = await import("./simctl.ts");
  serveSim = await import("./serve-sim.ts");
  ({ dataDir } = await import("../db-path.ts"));
  NOTE = path.join(dataDir, "devices", "simulators.json");
});

afterAll(async () => {
  await tabs.closeBrowserOf({ kind: "crew", id: null }, { forget: true });
  await devices.stopDevices();
  restoreEnv();
  await rmTestDataDir(DATA_DIR);
});

const TEST = `ios:${TEST_IPHONE}` as const;
const LEFT = "77777777-2222-4333-8444-555555555555";
/** The data folder of this process, which another test file may have set first. */
let dataDir: string;
let NOTE: string;

test("a download that is not the file it should be is not kept", async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response("something else") });
  try {
    expect(await tools.downloadTool("serve-sim", () => {}, server.url.origin)).toBe(false);
    expect(tools.toolDownload()).toEqual({ progress: null, failed: "serve-sim could not be downloaded: it is not the file it should be" });
    expect(existsSync(path.join(dataDir, "devices", "tools", "making"))).toBe(false);
  } finally {
    await server.stop(true);
  }
});

test.skipIf(!phone)("an iPhone starts in a tab, shows its picture, takes what is done, and ends when nobody uses it", async () => {
  const { done } = phone!;
  const s = await Looker.open(tabs);
  s.say({ t: "devices" });
  // Not the watch, and the newest system first.
  expect((await until("the devices", () => s.found)).find((f) => f.platform === "ios")).toEqual({
    platform: "ios",
    missing: null,
    devices: [
      { id: TEST, name: "Test iPhone", os: "iOS 26.5", running: false },
      { id: `ios:${BROKEN_IPHONE}`, name: "Broken iPhone", os: "iOS 18.6", running: false },
    ],
  });

  // Nothing is started, and nothing fetched, before the user asked for the program that shows it.
  s.say({ t: "device", tab: null, device: TEST });
  expect(await until("what is missing", () => s.tab?.problem)).toEqual({ kind: "tool", tool: "serve-sim" });
  expect(done()).toEqual([]);
  phone!.plantTool(dataDir);
  s.say({ t: "getTool" });

  await until("it to start", () => s.tab?.device?.power === "starting");
  await until("it to be on", () => s.tab?.device?.power === "on");
  await until("its size", () => s.tab?.size?.width === 400);
  expect(s.tab).toMatchObject({ title: "Test iPhone", url: "", size: { width: 400, height: 800 }, problem: null });
  await until("a picture", () => s.frames.at(-1)?.width === 400);
  expect(s.frames.at(-1)).toMatchObject({ width: 400, height: 800, turn: 0 });
  expect(done().slice(0, 1)).toEqual([`boot ${TEST_IPHONE}`]);
  expect(JSON.parse(readFileSync(NOTE, "utf8"))).toMatchObject([{ udid: TEST_IPHONE, fresh: false }]);

  const since = async (work: () => void, lines: number) => {
    const before = done().length;
    work();
    await until(`${lines} lines after ${before}: ${done().slice(before).join()}`, () => done().length >= before + lines);
    return done().slice(before);
  };
  expect(await since(() => {
    s.mouse("down", 200, 250);
    s.mouse("move", 200, 260);
    s.mouse("up", 200, 260);
  }, 3)).toEqual(["begin 0.5,0.313", "move 0.5,0.325", "end 0.5,0.325"]);
  expect(await since(() => {
    s.key("h", { text: "h" });
    s.key("Enter", { text: "\r" });
    s.key("a", { modifiers: 4 });
  }, 8)).toEqual(["down b", "up b", "down 28", "up 28", "down e3", "down 4", "up 4", "up e3"]);
  expect(await since(() => s.say({ t: "text", text: "á" }), 6)).toEqual(["down e2", "down 8", "up 8", "up e2", "down 4", "up 4"]);
  expect(await since(() => s.say({ t: "text", text: "Olá 日" }), 5)).toEqual(["clipboard Olá 日", "down e3", "down 19", "up 19", "up e3"]);
  s.say({ t: "copy", cut: false });
  await until("the copied text", () => s.copied === "Olá 日");
  // From the lower edge it leaves the app.
  expect(await since(() => {
    s.mouse("down", 200, 790);
    s.mouse("up", 200, 400);
  }, 2)).toEqual(["begin 0.5,0.988 edge 3", "end 0.5,0.5"]);
  expect(await since(() => s.say({ t: "press", button: "home" }), 1)).toEqual(["button home"]);

  s.say({ t: "press", button: "turn" });
  await until("it to lie on its side", () => s.tab?.device?.landscape);
  expect(s.tab?.size).toEqual({ width: 800, height: 400 });
  await until("a turned picture", () => s.frames.at(-1)?.turn === 1);
  // The point of the glass that is there now.
  expect((await since(() => {
    s.mouse("down", 600, 100);
    s.mouse("up", 600, 100);
  }, 2))[0]).toEqual("begin 0.25,0.25");

  // The same tab with another one, which can't start.
  s.say({ t: "device", tab: s.shown, device: `ios:${BROKEN_IPHONE}` });
  await until("why it didn't start", () => s.tab?.problem);
  expect(s.tab?.problem).toEqual({ kind: "device", text: "Unable to boot device because it cannot be located on disk." });
  s.say({ t: "close", tab: s.shown! });
  s.panel.close();
  await devices.stopDevices();
  await until("it to end", () => done().includes(`shutdown ${TEST_IPHONE}`));
  await until("that nobody has to end it later", () => readFileSync(NOTE, "utf8") === "[]");
}, 60_000);

test.skipIf(!phone)("without its live picture an iPhone is still seen, and can be set and used by agents", async () => {
  phone!.plantTool(dataDir, true);
  const { done } = phone!;
  const before = done().length;
  const s = await Looker.open(tabs);
  s.say({ t: "device", tab: null, device: TEST });
  await until("it to be on", () => s.tab?.device?.power === "on");
  expect(s.notices).toEqual([expect.stringMatching(/^The live picture of this simulator doesn't work on this Mac/)]);
  await until("a picture", () => s.frames.at(-1)?.width === 400);
  expect(s.tab).toMatchObject({ size: { width: 400, height: 800 }, problem: null });
  s.frames.length = 0;
  await until("the next one", () => s.frames.length > 0);
  s.mouse("down", 200, 250);
  const use = { device: { id: TEST }, user: "test" };
  expect(await devices.settingsOf(use, { dark: true })).toMatchObject({ dark: true });
  expect((await (await devices.runningOf(use))!.still()).readUInt32BE(16)).toBe(1200);
  expect(done().slice(before).filter((l) => !l.startsWith("io "))).toEqual([`boot ${TEST_IPHONE}`, `bootstatus ${TEST_IPHONE}`, `ui ${TEST_IPHONE} appearance dark`]);

  // Somebody ends it.
  const file = path.join(DATA_DIR, "planted", "state.json");
  writeFileSync(file, readFileSync(file, "utf8").replace(TEST_IPHONE, LEFT));
  await until("that it is gone", () => s.tab?.problem);
  expect(s.tab?.problem).toEqual({ kind: "device", text: "It was closed, or it crashed." });
  await until("that nobody has to end it later", () => readFileSync(NOTE, "utf8") === "[]");
  writeFileSync(file, readFileSync(file, "utf8").replace(LEFT, TEST_IPHONE).replace("Booted", "Shutdown").replace('"appearance":"dark"', '"appearance":"light"'));
  s.say({ t: "close", tab: s.shown! });
  s.panel.close();
  await devices.stopDevices();
}, 60_000);

test.skipIf(!phone)("a fresh iPhone is made for its tab, is set as the user wants it, and is deleted afterwards", async () => {
  phone!.plantTool(dataDir);
  const { done } = phone!;
  const before = done().length;
  const s = await Looker.open(tabs);
  s.say({ t: "device", tab: null, device: TEST, fresh: true });
  await until("it to be on", () => s.tab?.device?.power === "on");
  expect(s.tab).toMatchObject({ title: "Fresh Test iPhone", device: { id: TEST, fresh: true } });
  const [made, boot] = done().slice(before);
  expect(made).toBe("create Fresh Test iPhone com.apple.CoreSimulator.SimDeviceType.iPhone-17 com.apple.CoreSimulator.SimRuntime.iOS-26-5");
  const udid = boot!.slice("boot ".length);
  expect(udid).not.toBe(TEST_IPHONE);
  expect(JSON.parse(readFileSync(NOTE, "utf8"))).toMatchObject([{ udid, fresh: true }]);
  // It isn't one more to choose.
  s.say({ t: "devices" });
  expect((await until("the devices", () => s.found)).find((f) => f.platform === "ios")!.devices).toHaveLength(2);
  expect(s.use).toEqual({ running: 1, limit: null });

  s.say({ t: "set", change: {} });
  expect(await until("how it is set", () => s.settings)).toEqual({ dark: false, text: "normal", place: null });
  s.say({ t: "set", change: { dark: true, text: "largest", place: { latitude: 48.8584, longitude: 2.2945 } } });
  await until("the change", () => s.settings?.dark);
  expect(s.settings).toEqual({ dark: true, text: "largest", place: { latitude: 48.8584, longitude: 2.2945 } });
  s.say({ t: "set", change: { place: null } });
  await until("no place", () => s.settings?.place === null);
  expect(done().filter((l) => l.startsWith("location"))).toEqual([`location ${udid} set 48.8584,2.2945`, `location ${udid} clear`]);

  s.say({ t: "close", tab: s.shown! });
  s.panel.close();
  await devices.stopDevices();
  await until("it to be deleted", () => done().includes(`delete ${udid}`));
  await until("that nobody has to end it later", () => readFileSync(NOTE, "utf8") === "[]");
}, 60_000);

test.skipIf(!phone)("what a crashed core left running is ended, and nothing else", async () => {
  mkdirSync(path.dirname(NOTE), { recursive: true });
  await simctl.simctl(["boot", TEST_IPHONE]);
  // The user started that one again since.
  writeFileSync(NOTE, JSON.stringify([{ udid: TEST_IPHONE, fresh: false, booted: "2026-01-01T00:00:00Z" }, { udid: BROKEN_IPHONE, fresh: false }, { udid: LEFT, fresh: true }, { udid: "booted" }, 3]));
  const before = phone!.done().length;
  await devices.endLeftDevices();
  expect(phone!.done().slice(before)).toEqual([`shutdown ${BROKEN_IPHONE}`, `shutdown ${LEFT}`, `delete ${LEFT}`]);
  expect(readFileSync(NOTE, "utf8")).toBe("[]");

  // Started by them in the moment Agetor wanted to: it stays theirs too.
  await simctl.bootSimulator(TEST_IPHONE);
  await simctl.endSimulator(TEST_IPHONE);
  expect(phone!.done().slice(before)).not.toContain(`shutdown ${TEST_IPHONE}`);
  const { booted } = (await simctl.listSimulators()).find((d) => d.udid === TEST_IPHONE)!;
  writeFileSync(NOTE, JSON.stringify([{ udid: TEST_IPHONE, fresh: false, booted }]));
  await devices.endLeftDevices();
  expect(phone!.done().at(-1)).toBe(`shutdown ${TEST_IPHONE}`);

  // Several that start and end at once are all written down.
  const made = Array.from({ length: 8 }, () => crypto.randomUUID().toUpperCase());
  await Promise.all(made.map((udid) => simctl.bootSimulator(udid).catch(() => {})));
  expect(readFileSync(NOTE, "utf8")).toBe("[]");
});

test.skipIf(!phone)("a task that was archived while its fresh phone starts keeps none running, and nobody takes a phone from another task", async () => {
  phone!.plantTool(dataDir);
  const { done } = phone!;
  const [one, two] = [{ kind: "task", id: "one" }, { kind: "task", id: "two" }] as const;
  const { deviceToOpen, whenOn } = await import("./pick.ts");
  const { device } = await deviceToOpen(one, "Test iPhone", true);
  const starts = device.open();
  await tabs.closeBrowserOf(one, { forget: false });
  await expect(starts).rejects.toThrow("the tab was closed");
  await devices.stopDevices();
  const [udid] = done().findLast((l) => l.startsWith("shown "))!.split(" ").slice(1);
  await until("it to be deleted", () => done().includes(`delete ${udid}`));

  // The first task had the phone, its tab sleeps, and the second one has it now.
  await tabs.closeBrowserOf(one, { forget: true });
  const mine = (await deviceToOpen(one, "Test iPhone", false)).device;
  await whenOn(mine);
  await tabs.closeBrowserOf(one, { forget: false });
  const theirs = await deviceToOpen(two, "Test iPhone", false);
  expect(theirs.note).toBe("");
  await whenOn(theirs.device);
  await expect(mine.open()).rejects.toThrow();
  const next = await deviceToOpen(one, "Test iPhone", false);
  expect(next).toMatchObject({ device: { device: { fresh: true } }, note: expect.stringContaining("Another task uses the Test iPhone") });
  for (const owner of [one, two]) await tabs.closeBrowserOf(owner, { forget: true });
  await devices.stopDevices();
}, 60_000);

test("a simulator is what Xcode says it is", () => {
  const one = (name: string, state: string, isAvailable = true) => ({ udid: name, name, state, isAvailable, deviceTypeIdentifier: "x" });
  const found = simctl.simulatorsIn({
    devices: {
      "com.apple.CoreSimulator.SimRuntime.iOS-18-6": [one("old", "Shutdown"), one("runs", "Booted"), one("gone", "Shutdown", false)],
      "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [one("new", "Shutdown")],
      "com.apple.CoreSimulator.SimRuntime.tvOS-26-5": [one("tv", "Shutdown")],
    },
  });
  expect(found.map((d) => [d.id, d.os, d.running])).toEqual([["ios:runs", "iOS 18.6", true], ["ios:new", "iOS 26.5", false], ["ios:old", "iOS 18.6", false]]);
});

test("pictures come out of the stream whole, however they are cut", () => {
  const got: string[] = [];
  const read = serveSim.partReader((data) => got.push(new TextDecoder().decode(data)));
  const all = Buffer.from(["one", "two\r\n\r\n", ""].map((s) => `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${s.length}\r\n\r\n${s}\r\n`).join(""));
  for (const byte of all) read(Uint8Array.from([byte]));
  read(all);
  expect(got).toEqual(["one", "two\r\n\r\n", "", "one", "two\r\n\r\n", ""]);
});

test("a point of the picture is a point of the glass, however it is held", () => {
  const at = (o: Parameters<typeof onUprightGlass>[2]) => onUprightGlass(0.25, 0.125, o);
  expect([at("portrait"), at("landscape_left"), at("portrait_upside_down"), at("landscape_right")]).toEqual([{ x: 0.25, y: 0.125 }, { x: 0.125, y: 0.75 }, { x: 0.75, y: 0.875 }, { x: 0.875, y: 0.25 }]);
});

test("text is typed as an American keyboard has it, and what that lacks is not", () => {
  expect(strokesOf("aZ1!0)\n")).toEqual([{ usage: 4, shift: false }, { usage: 0x1d, shift: true }, { usage: 0x1e, shift: false }, { usage: 0x1e, shift: true }, { usage: 0x27, shift: false }, { usage: 0x27, shift: true }, { usage: 0x28, shift: false }]);
  // Accents as on a Mac.
  expect(strokesOf("Éç€")).toEqual([{ usage: 8, shift: false, option: true }, { usage: 8, shift: true }, { usage: 6, shift: false, option: true }, { usage: 0x1f, shift: true, option: true }]);
  expect(strokesOf("e\u0301")).toEqual(strokesOf("é"));
  for (const none of ["日", "é日", "ẽ", "ệ", "🙂"]) expect(strokesOf(none)).toBeNull();
});

test("whether there are any is read from their folders", async () => {
  const { hasSimulators } = await import("./simctl.ts");
  const folder = path.join(DATA_DIR, "made");
  expect(hasSimulators(folder)).toBe(false);
  mkdirSync(folder);
  writeFileSync(path.join(folder, "device_set.plist"), "");
  expect(hasSimulators(folder)).toBe(false);
  mkdirSync(path.join(folder, TEST_IPHONE));
  expect(hasSimulators(folder)).toBe(true);
});
