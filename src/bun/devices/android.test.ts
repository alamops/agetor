// An Android device in a tab, over a stand-in for Google's emulator.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseDeviceId } from "../../shared/device.ts";
import { canPlantDevices, plantAndroid } from "../../test-devices.ts";
import { rmTestDataDir, snapshotTestEnv } from "../test-data-dir.ts";
import { androidVersion, avdFrom, findAndroidSdk, listAvds, parseIni, sdkCandidates } from "./android-sdk.ts";
import { bytes, double, floats, int, Message, messageReader, text } from "./grpc.ts";
import { Looker, until } from "../../test-device-looker.ts";
import { InTurn, pixelsFor, WheelFinger } from "./screen.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "AGETOR_XCRUN_BIN", "ANDROID_HOME", "ANDROID_SDK_ROOT", "ANDROID_USER_HOME", "ANDROID_AVD_HOME"]);
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-android-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
delete process.env.ANDROID_AVD_HOME;
const phone = canPlantDevices ? plantAndroid(path.join(DATA_DIR, "planted")) : null;
if (phone) Object.assign(process.env, phone.env);

let tabs: typeof import("../browser/tabs.ts");
let devices: typeof import("./devices.ts");
let screens: typeof import("./android-screen.ts");
/** The one of this process, which another test file may have set first. */
let dataDir: string;
let emulators: typeof import("./emulator.ts");

beforeAll(async () => {
  tabs = await import("../browser/tabs.ts");
  devices = await import("./devices.ts");
  screens = await import("./android-screen.ts");
  emulators = await import("./emulator.ts");
  ({ dataDir } = await import("../db-path.ts"));
});

afterAll(async () => {
  await tabs.closeBrowserOf({ kind: "crew", id: null }, { forget: true });
  await devices.stopDevices();
  restoreEnv();
  await rmTestDataDir(DATA_DIR);
});

test.skipIf(!phone)("a phone starts in a tab, shows its picture, takes what is done, and ends when nobody uses it", async () => {
  const { done } = phone!;
  const s = await Looker.open(tabs);
  s.say({ t: "devices" });
  const [android] = (await until("the devices", () => s.found)).filter((f) => f.platform === "android");
  // Not the watch.
  expect(android).toEqual({
    platform: "android",
    missing: null,
    devices: [
      { id: "android:Broken", name: "Broken Phone", os: "Android 14", running: false },
      { id: "android:Test_Phone", name: "Test Phone", os: "Android 16", running: false },
    ],
  });

  s.say({ t: "device", tab: null, device: "android:Test_Phone" });
  await until("it to start", () => s.tab?.device?.power === "starting");
  await until("it to be on", () => s.tab?.device?.power === "on");
  expect(s.tab).toMatchObject({ title: "Test Phone", url: "", size: { width: 360, height: 800 }, problem: null, loading: false });
  const frame = await until("a picture", () => s.frames.at(-1));
  // As large as the panel can show it, and in points as large as it is.
  expect([frame.width, frame.height]).toEqual([360, 800]);
  expect(new DataView(frame.image.buffer, frame.image.byteOffset).getUint32(20)).toBe(400);
  expect(done()[0]).toContain("started -avd Test_Phone");
  expect(done()[0]).toContain("-grpc-use-token");
  await until("no lesson in handwriting", () => done().includes("settings put secure stylus_handwriting_enabled 0"));

  const since = async (work: () => void, lines: number) => {
    const before = done().length;
    work();
    await until(`${lines} lines after ${before}`, () => done().length >= before + lines);
    return done().slice(before);
  };
  expect(await since(() => {
    s.mouse("down", 100, 150);
    s.mouse("up", 100, 150);
  }, 2)).toEqual(["touch 200,300 1", "touch 200,300 0"]);
  expect(await since(() => {
    s.key("h", { text: "h" });
    s.key("Enter", { text: "\r" });
    s.key("Escape");
    s.key("a", { modifiers: 4 });
    s.say({ t: "text", text: "Olá" });
  }, 6)).toEqual(["text h", "keyevent 66", "keyevent 4", "keycombination 113 29", "clipboard Olá", "keyevent 279"]);
  expect(await since(() => s.say({ t: "text", text: "it's $1" }), 1)).toEqual(["text it's $1"]);
  // A button waits for what was typed before it.
  expect(await since(() => {
    s.key("i", { text: "i" });
    s.key("Escape");
    s.say({ t: "press", button: "recents" });
  }, 3)).toEqual(["text i", "keyevent 4", "keyevent 187"]);
  s.say({ t: "copy", cut: false });
  await until("the copied text", () => s.copied === "Olá");

  // The wheel is a finger, which goes up when the content is to go up.
  const wheel = await since(() => s.say({ t: "wheel", x: 100, y: 400, dx: 0, dy: 50, modifiers: 0 }), 3);
  expect(wheel).toEqual(["touch 200,800 1", "touch 200,700 1", "touch 200,700 0"]);

  // What a comment is on. Not what is typed there.
  s.say({ t: "point", x: 150, y: 150 });
  await until("what is there", () => s.pointed?.what === 'text "Pay $54.00"');
  s.say({ t: "pick", on: { x: 100, y: 520 } });
  await until("what was picked", () => s.picked);
  expect(s.picked).toMatchObject({ rect: { x: 30, y: 500, width: 300, height: 50 }, spot: { what: 'field "Name"', device: "Test Phone, Android 16", app: "com.acme.shop" }, hide: [{ x: 30, y: 500 }] });

  s.say({ t: "press", button: "turn" });
  await until("it to lie on its side", () => s.tab?.device?.landscape);
  expect(s.tab?.size).toEqual({ width: 800, height: 360 });
  const turned = await since(() => {
    s.mouse("down", 150, 260);
    s.mouse("up", 150, 260);
  }, 2);
  expect(turned).toEqual(["touch 200,300 1", "touch 200,300 0"]);

  // The same tab with another one, which can't start.
  s.say({ t: "device", tab: s.shown, device: "android:Broken" });
  await until("why it didn't start", () => s.tab?.problem);
  expect(s.tab?.problem).toEqual({ kind: "device", text: "Not enough space to create userdata partition." });
  s.say({ t: "close", tab: s.shown! });
  s.panel.close();
  await devices.stopDevices();
  await until("it to end", () => done().includes("state 5"));
}, 60_000);

test.skipIf(!phone)("a fresh one starts empty from files of its own, is set as the user wants it, and is deleted afterwards", async () => {
  const { done, env } = phone!;
  const theirs = path.join(env.ANDROID_USER_HOME, "avd", "Test_Phone.avd");
  writeFileSync(path.join(theirs, "userdata.img"), "as it starts");
  writeFileSync(path.join(theirs, "userdata-qemu.img"), "their apps");
  const FRESH = path.join(dataDir, "devices", "fresh");
  const before = done().length;
  const s = await Looker.open(tabs);
  s.say({ t: "device", tab: null, device: "android:Test_Phone", fresh: true });
  await until("it to be on", () => s.tab?.device?.power === "on");
  expect(s.tab).toMatchObject({ title: "Fresh Test Phone", device: { id: "android:Test_Phone", fresh: true } });
  const name = /-avd (Test_Phone-fresh-[0-9a-f]{8}) /.exec(done()[before]!)![1]!;
  expect(done()[before]).toContain("-no-snapshot");
  expect(readdirSync(path.join(FRESH, `${name}.avd`)).sort()).toEqual(["config.ini", "userdata.img"]);
  expect(readFileSync(path.join(FRESH, `${name}.avd`, "config.ini"), "utf8")).not.toContain("displayname");

  s.say({ t: "set", change: {} });
  expect(await until("how it is set", () => s.settings)).toEqual({ dark: false, text: "normal", place: null });
  s.say({ t: "set", change: { dark: true, text: "large", place: { latitude: 48.8584, longitude: 2.2945 } } });
  await until("the change", () => s.settings?.dark);
  expect(s.settings).toEqual({ dark: true, text: "large", place: { latitude: 48.8584, longitude: 2.2945 } });
  expect(done()).toContain("at 48.8584,2.2945");

  // With one device allowed, a second one has to wait for this one to be closed.
  const first = s.shown!;
  s.say({ t: "deviceLimit", limit: 1 });
  await until("the limit", () => s.use?.limit === 1);
  expect(s.use?.running).toBe(1);
  s.say({ t: "device", tab: null, device: "android:Test_Phone" });
  await until("why it doesn't start", () => s.tab?.problem);
  expect(s.tab?.problem).toEqual({ kind: "device", text: "A device runs already, and more are not allowed. Close one, or change the limit on the page of a new tab." });
  s.say({ t: "close", tab: first });
  s.say({ t: "device", tab: s.shown, device: "android:Test_Phone" });
  await until("the other one", () => s.tab?.device?.power === "on");
  // Closed, it would have waited a minute for somebody. The other one needed its place.
  await until("its files to be deleted", () => readdirSync(FRESH).length === 0 && !existsSync(path.join(dataDir, "devices", `${name}.log`)));
  s.say({ t: "deviceLimit", limit: null });
  await until("no limit", () => s.use?.limit === null);
  s.say({ t: "close", tab: s.shown! });
  s.panel.close();
  await devices.stopDevices();
}, 60_000);

test.skipIf(!phone)("a phone that took too long to start is still Agetor's: used when it is asked for again, else ended", async () => {
  const { patience, runningAvds } = await import("./emulator.ts");
  const { done, env } = phone!;
  const slow = path.join(env.ANDROID_USER_HOME, "avd", "Test_Phone.avd", "slow");
  const use = { device: { id: "android:Test_Phone" as const }, user: "test" };
  const starts = () => done().filter((l) => l.startsWith("started -avd Test_Phone ")).length;
  const before = starts();
  patience.startMs = 1500;
  try {
    writeFileSync(slow, "");
    await expect(devices.useDevice(use)).rejects.toThrow();
    // Not a second one beside it.
    const again = devices.useDevice(use);
    await Bun.sleep(300);
    rmSync(slow);
    await again;
    expect(starts()).toBe(before + 1);
    await devices.stopDevices();
    await until("it to end", () => runningAvds().size === 0);

    writeFileSync(slow, "");
    await expect(devices.useDevice(use)).rejects.toThrow();
    rmSync(slow);
    await until("the late one", () => starts() === before + 2);
    await until("it to end too", () => runningAvds().size === 0);
  } finally {
    patience.startMs = 60_000;
    rmSync(slow, { force: true });
  }
}, 60_000);

test("messages are written and read as the emulator writes them", () => {
  const m = new Message(Uint8Array.from([...int(1, 300), ...text(2, "é"), ...bytes(3, int(1, 7)), ...double(4, 1.5), ...floats(5, [90]), ...int(6, 2 ** 40)]));
  expect([m.int(1), m.text(2), m.message(3).int(1), m.int(6), m.int(99)]).toEqual([300, "é", 7, 2 ** 40, 0]);
  expect([...int(1, 300)]).toEqual([8, 172, 2]);
  expect(() => new Message(Uint8Array.from([10, 5, 1]))).toThrow();

  const got: string[] = [];
  const read = messageReader((data) => got.push(new TextDecoder().decode(data)));
  const all = Buffer.concat(["one", "", "three"].map((s) => Buffer.concat([Buffer.from([0, 0, 0, 0, s.length]), Buffer.from(s)])));
  for (const byte of all) read(Buffer.from([byte]));
  read(all);
  expect(got).toEqual(["one", "", "three", "one", "", "three"]);
});

test.skipIf(!phone)("a shell that stays open runs one command after the other, and starts again when it was lost", async () => {
  const { AdbShell, quoted } = await import("./adb-shell.ts");
  const shell = new AdbShell(path.join(phone!.env.ANDROID_HOME, "platform-tools", "adb"), "emulator-5554");
  expect(await Promise.all([shell.run("sleep 0.05; printf one"), shell.run(`printf %s ${quoted("it's $HOME")}`), shell.run("cat")])).toEqual(["one", "it's $HOME", ""]);
  await expect(shell.run("echo no such thing >&2; false")).rejects.toThrow("no such thing");
  const lost = shell.run("exit 3");
  await expect(lost).rejects.toThrow("the device is gone");
  expect(await shell.run("echo again")).toBe("again\n");
  shell.close();
  await expect(shell.run("true")).rejects.toThrow();
});

test.skipIf(!phone)("a shell waits for the server of adb when somebody else starts it at the same moment", async () => {
  const { AdbShell } = await import("./adb-shell.ts");
  const adb = path.join(DATA_DIR, "adb");
  const first = path.join(DATA_DIR, "first");
  writeFileSync(adb, `#!/bin/sh\nif [ ! -e "${first}" ]; then touch "${first}"; echo "ADB server didn't ACK" >&2; exit 1; fi\nexec /bin/sh\n`, { mode: 0o755 });
  const shell = new AdbShell(adb, "emulator-5554");
  const early = [shell.run("echo one"), shell.run("echo two")];
  await until("the first to have failed", () => existsSync(first));
  await Bun.sleep(200);
  expect(await Promise.all([...early, shell.run("echo three")])).toEqual(["one\n", "two\n", "three\n"]);
  shell.close();
});

test("a device is what its files say it is", () => {
  const ini = "hw.lcd.width = 1080\r\nhw.lcd.height=2400\nhw.lcd.density=420\nimage.sysdir.1=system-images/android-36.1/google_apis_playstore/arm64-v8a/\n";
  expect(avdFrom("Pixel_9", parseIni(ini))).toEqual({ name: "Pixel_9", title: "Pixel 9", os: "Android 16", width: 1080, height: 2400, density: 420 });
  // Made without a word on which phone it is like.
  expect(avdFrom("Plain", { "image.sysdir.1": "system-images/android-35/google_apis/x86_64/" })).toMatchObject({ os: "Android 15", width: 320, height: 640, density: 160 });
  expect(avdFrom("TV", parseIni(`${ini}tag.id=android-tv`))).toBeNull();
  expect(avdFrom("Empty", {})).toBeNull();
  expect([androidVersion(29), androidVersion(32), androidVersion(33), androidVersion(9)]).toEqual(["Android 10", "Android 12L", "Android 13", "Android (API 9)"]);
  expect(sdkCandidates("win32", { LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" }, "C:\\Users\\a")).toEqual(["C:\\Users\\a\\AppData\\Local\\Android\\Sdk"]);
  expect(sdkCandidates("darwin", { ANDROID_HOME: "/x" }, "/Users/a").slice(0, 2)).toEqual(["/x", "/Users/a/Library/Android/sdk"]);
  expect(findAndroidSdk({ ANDROID_HOME: DATA_DIR, PATH: "" })?.home).not.toBe(DATA_DIR);
  expect([parseDeviceId("android:Pixel_9"), parseDeviceId("android:../x"), parseDeviceId("tv:x"), parseDeviceId(3)]).toEqual(["android:Pixel_9", null, null, null]);
});

test("a phone comes before a device that is like none", () => {
  const folder = mkdtempSync(path.join(tmpdir(), "agetor-avds-"));
  const image = "image.sysdir.1=system-images/android-35/google_apis/x86_64/\n";
  for (const [name, size] of [["A_bare", ""], ["A_plain", "hw.lcd.width=320\nhw.lcd.height=640\n"], ["B_phone", "hw.lcd.width=1080\nhw.lcd.height=2400\n"]] as const) {
    mkdirSync(path.join(folder, `${name}.avd`));
    writeFileSync(path.join(folder, `${name}.avd`, "config.ini"), image + size);
    writeFileSync(path.join(folder, `${name}.ini`), "");
  }
  expect(listAvds(folder).map((a) => a.name)).toEqual(["B_phone", "A_bare", "A_plain"]);
  rmSync(folder, { recursive: true });
});

test("an emulator is found by what it says about itself", () => {
  const { announcedIn, announceFolders, emulatorArgs, whyNot } = emulators;
  expect(announcedIn("grpc.port=8655\ngrpc.token=abc\navd.id=trial\nport.serial=5554\n")).toEqual({ avd: "trial", port: 8655, token: "abc", serial: "emulator-5554", locked: false });
  expect(announcedIn("grpc.port=8655\ngrpc.jwks=/x\navd.id=trial\nport.serial=5554\n")?.locked).toBe(true);
  expect(announcedIn("avd.id=trial\n")).toBeNull();
  expect(announceFolders("linux", { XDG_RUNTIME_DIR: "/run/user/7" }, "/home/a", 7)[0]).toBe(path.join("/run/user/7", "avd", "running"));
  expect(emulatorArgs("a", "linux", {})).toContain("-no-window");
  expect(emulatorArgs("a", "linux", { DISPLAY: ":0" })).toContain("-qt-hide-window");
  expect(whyNot("INFO    | hello\nFATAL   | Running multiple emulators\n")).toBe("Running multiple emulators");
  expect(whyNot("INFO    | library not found\n")).toBe("library not found");
});

test("a point of a turned picture is a point of the glass", () => {
  const glass = { width: 1000, height: 2000 };
  expect([0, 1, 2, 3].map((rotation) => screens.onGlass(100, 200, rotation, glass))).toEqual([{ x: 100, y: 200 }, { x: 800, y: 100 }, { x: 900, y: 1800 }, { x: 200, y: 1900 }]);
  expect(pixelsFor({ width: 400, height: 800 }, { width: 600, height: 400, scale: 2 })).toEqual({ width: 400, height: 800 });
  expect(pixelsFor({ width: 400, height: 800 }, { width: 900, height: 2000, scale: 1 })).toEqual({ width: 400, height: 800 });
});

test("a wheel at the edge of the screen puts the finger down again", () => {
  const did: string[] = [];
  const finger = new WheelFinger(() => ({ width: 100, height: 100 }), (type, x, y) => did.push(`${type} ${x},${y}`));
  finger.turn(50, 20, 0, 10);
  finger.turn(50, 20, 0, 10);
  finger.turn(50, 20, 0, 10);
  finger.lift();
  expect(did).toEqual(["down 50,20", "move 50,10", "move 50,6", "up 50,6", "down 50,20", "move 50,10", "up 50,10"]);
});

test("of moves that wait only the newest is done, letters are typed together, and nothing goes past what came after", async () => {
  const turn = new InTurn();
  const did: string[] = [];
  const say = (what: string) => async () => {
    await Bun.sleep(1);
    did.push(what);
  };
  turn.do(say("down"));
  turn.move(say("a"));
  turn.move(say("b"));
  turn.do(say("up"));
  turn.move(say("c"));
  for (const letter of ["x", "y"]) turn.type(letter, (all) => say(`typed ${all}`)());
  turn.do(say("Enter"));
  turn.type("z", (all) => say(`typed ${all}`)());
  const last = Promise.withResolvers<void>();
  turn.do(async () => last.resolve());
  await last.promise;
  expect(did).toEqual(["down", "b", "up", "c", "typed xy", "Enter", "typed z"]);
});

test("a button waits for the key before it", async () => {
  const done: string[] = [];
  const waits: (() => void)[] = [];
  const emulator = {
    grpc: { closed: new Promise(() => {}), call: () => new Promise(() => {}) },
    shell: { run: (command: string) => (done.push(command), new Promise<void>((resolve) => waits.push(resolve))) },
  };
  const nothing = () => {};
  const screen = new screens.AndroidScreen(emulator as never, { width: 1080, height: 2400, density: 420 } as never, { onFrame: nothing, onState: nothing, onGone: nothing });
  screen.input({ t: "key", down: true, key: "Escape", code: "Escape", modifiers: 0 } as never);
  const pressed = screen.press("recents");
  await Bun.sleep(0);
  expect(done).toEqual(["input keyevent 4"]);
  waits.shift()!();
  await Bun.sleep(0);
  expect(done).toEqual(["input keyevent 4", "input keyevent 187"]);
  waits.shift()!();
  await pressed;
  screen.close();
});
