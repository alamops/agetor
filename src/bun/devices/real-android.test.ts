// The Android side against Google's own emulator. It needs one, and minutes,
// so it runs only where it is asked for (.github/workflows/devices.yml):
//
//   AGETOR_REAL_ANDROID=<the name of an Android virtual device>
//   AGETOR_REAL_ANDROID_PLAIN=<one that was made without naming a phone>
//   AGETOR_REAL_DISPLAY=<where a window can open, such as :99>

import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { PartPointer } from "./parts.ts";
import type { ScreenHooks } from "./screen.ts";
import { settled } from "../fixtures/devices/settled.ts";
import { rmTestDataDir, snapshotTestEnv } from "../test-data-dir.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR"]);
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-real-android-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
const name = process.env.AGETOR_REAL_ANDROID;

afterAll(async () => {
  if (name) await (await import("./devices.ts")).stopDevices();
  restoreEnv();
  await rmTestDataDir(DATA_DIR);
});

test.skipIf(!name)("a real one: its picture, taps upright and on its side, typing, copying, and its end", async () => {
  const { findDevices, openScreen, settingsOf, stopDevices, useDevice } = await import("./devices.ts");
  const { emulatorOf } = await import("./emulator.ts");
  const { listAvds } = await import("./android-sdk.ts");
  const t0 = Date.now();
  const say = (...what: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)} s]`, ...what);
  let said = async () => "";
  const until = async <T>(what: string, look: () => T | Promise<T>, ms = 60_000): Promise<NonNullable<T>> => {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(200)) {
      const got = await look();
      if (got) return got as NonNullable<T>;
    }
    say("on the screen", (await said().catch(String)).slice(0, 4000));
    throw new Error(`never: ${what}`);
  };

  const id = `android:${name}` as const;
  expect((await findDevices()).flatMap((f) => f.devices).find((d) => d.id === id)).toMatchObject({ running: false });
  let frames = 0;
  let size = 0;
  let last = { width: 0, height: 0 };
  let gone = false;
  const hooks: ScreenHooks = {
    onFrame: (image, width, height) => {
      frames++;
      size += image.length;
      last = { width, height };
    },
    onState: () => {},
    onGone: () => {
      gone = true;
    },
  };
  const avd = listAvds().find((a) => a.name === name)!;
  const screen = await openScreen({ device: { id }, user: "test" }, hooks);
  say("it answers");
  screen.show({ width: 600, height: 900, scale: 1 });
  await until("a picture", () => frames > 0);
  say("the first picture", last);
  await until("it to have started", () => screen.ready, 300_000);
  say("it has started");
  const { shell } = await emulatorOf(avd);
  const scale = avd.density / 160;

  // What is on it and where, from Android itself.
  const dump = () => shell.run("rm -f /sdcard/ui.xml; uiautomator dump /sdcard/ui.xml 2>&1; cat /sdcard/ui.xml");
  said = async () => `${await shell.run("logcat -b events -d | grep -E 'am_anr|am_kill|am_crash' | tail -5; dumpsys window | grep mCurrentFocus")}\n${(await dump()).replace(/ (?!text|content-desc|resource-id|focused|bounds)[a-z-]+="[^"]*"/g, "")}`;
  const tap = ({ x, y }: { x: number; y: number }) => {
    for (const type of ["down", "up"] as const) screen.input({ t: "mouse", type, x, y, button: "left", buttons: 1, clicks: 1, modifiers: 0 });
  };
  const on = async (what: RegExp): Promise<{ x: number; y: number } | null> => {
    const xml = await dump().catch(() => "");
    const place = (part: RegExp) => {
      const node = (xml.match(/<node [^>]*>/g) ?? []).find((n) => part.test(/ text="([^"]*)"/.exec(n)?.[1] ?? "") || part.test(/ resource-id="([^"]*)"/.exec(n)?.[1] ?? ""));
      const [, x1, y1, x2, y2] = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node ?? "") ?? [];
      return x1 === undefined ? null : { x: (Number(x1) + Number(x2)) / 2 / scale, y: (Number(y1) + Number(y2)) / 2 / scale };
    };
    // On a slow machine Android asks whether to wait for an app that is slow, over the one that is tried.
    const wait = place(/^android:id\/aerr_wait$/);
    if (!wait) return place(what);
    say("Android asks to wait for an app");
    tap(wait);
    return null;
  };
  const openSettings = () => shell.run("am start -W -a android.settings.SETTINGS --activity-clear-task");

  say("its load", await settled(shell, () => on(/^$/)));

  tap(await until("the settings", async () => ((await openSettings().catch(() => "")) ? on(/^Connected devices$/) : null), 120_000));
  await until("what a tap opens", () => on(/^Pair new device$/));
  say("a tap works");
  screen.input({ t: "key", down: true, key: "Escape", code: "", keyCode: 0, text: "", modifiers: 0, location: 0, repeat: false });
  await until("the way back", () => on(/^Connected devices$/));
  say("back works");
  const network = await until("the first of the list again", () => on(/^Network &amp; internet$/));
  const picked = await new PartPointer(screen, name!).pick({ x: Math.round(network.x), y: Math.round(network.y) });
  say("a comment is told", picked?.rect, picked?.spot);
  expect(picked?.spot).toMatchObject({ what: 'text "Network & internet"', app: "com.android.settings" });

  const before = frames;
  const from = Date.now();
  size = 0;
  while (Date.now() - from < 4000) {
    for (let i = 0; i < 20; i++) {
      screen.input({ t: "wheel", x: 150, y: 400, dx: 0, dy: Math.floor((Date.now() - from) / 1000) % 2 ? -20 : 20, modifiers: 0 });
      await Bun.sleep(16);
    }
  }
  say(`${((frames - before) / 4).toFixed(1)} pictures a second of ${Math.round(size / (frames - before) / 1024)} KB while it scrolls`);
  expect(frames - before).toBeGreaterThan(8);

  await shell.run("am start -W -a android.settings.APP_SEARCH_SETTINGS");
  // What is written before a field has the focus goes nowhere.
  tap(await until("a field", () => on(/:id\/open_search_view_edit_text$/)));
  await until("the field to have the focus", async () => /:id\/open_search_view_edit_text"[^>]* focused="true"/.test(await dump()));
  const key = (name: string, code: number, modifiers = 0) => screen.input({ t: "key", down: true, key: name, code: "", keyCode: code, text: "", modifiers, location: 0, repeat: false });
  // Told by what is copied from it. An app that is still starting may lose letters, so they are written again.
  const writes = async (...parts: string[]) => {
    key("a", 65, 2);
    for (const part of parts) {
      screen.input({ t: "text", text: part });
      key("End", 35);
    }
    key("a", 65, 2);
    const copied = await screen.copy(false);
    if (copied === parts.join("")) return true;
    say("copied until now", copied);
    // Another app may have asked for something over it.
    await on(/^$/);
    return false;
  };
  await until("what was typed", () => writes("wall"));
  await until("what can't be typed", () => writes("wall", "é日"));
  say("typing and copying work");

  await shell.run("settings put system accelerometer_rotation 1");
  await openSettings();
  await screen.press("turn");
  await until("its side", () => screen.landscape && last.width > last.height);
  await Bun.sleep(2000);
  // A slow machine may still turn it.
  await until("what a tap opens there", async () => {
    const there = await on(/^Connected devices$|^Network &amp; internet$/);
    if (there) tap(there);
    await Bun.sleep(5000);
    return on(/^Pair new device$|^Internet$/);
  });
  say("a tap on its side works", last);
  await screen.press("turn");
  await until("it to stand", () => !screen.landscape && last.height > last.width);

  const wanted = { dark: true, text: "largest" as const, place: { latitude: 48.8584, longitude: 2.2945 } };
  const use = { device: { id }, user: "test" };
  say("as it is", await settingsOf(use));
  expect(await settingsOf(use, wanted)).toEqual(wanted);
  const { grpc } = await emulatorOf(avd);
  const there = await grpc.call("getGps");
  expect([there.double(2), there.double(3)]).toEqual([48.8584, 2.2945]);
  say("what Android says of it", (await shell.run("dumpsys location")).match(/last location=.*/g));
  expect(await settingsOf(use, { dark: false, text: "normal", place: null })).toEqual({ dark: false, text: "normal", place: null });
  expect(await shell.run("cmd uimode night")).toContain("no");
  say("it can be set");

  await stopDevices();
  await until("its end", () => gone);
  await until("its end in the list", async () => !(await findDevices()).flatMap((f) => f.devices).find((d) => d.id === id)?.running);
  say("it ended");

  // Those somebody starts in a shell, with a window and without: they can be used here, and go on afterwards.
  const { announceFolders } = await import("./emulator.ts");
  const { findAndroidSdk } = await import("./android-sdk.ts");
  const sdk = findAndroidSdk()!;
  const plain = process.env.AGETOR_REAL_ANDROID_PLAIN ?? name!;
  const plainAvd = listAvds().find((a) => a.name === plain)!;
  const plainId = `android:${plain}` as const;
  const runs = async () => (await findDevices()).flatMap((f) => f.devices).find((d) => d.id === plainId)?.running;
  const display = process.env.AGETOR_REAL_DISPLAY;
  say("its file", readFileSync(path.join(plainAvd.folder, "config.ini"), "utf8").match(/^(hw\.(lcd|device)|skin|avd\.ini).*/gm));
  for (const [how, args, env] of [["no window", ["-no-window"], {}], ...(display ? [["a window", ["-gpu", "swiftshader_indirect"], { DISPLAY: display }] as const] : [])] as const) {
    const inShell = Bun.spawn([sdk.emulator, "-avd", plain, "-no-audio", "-no-snapshot", ...args], { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, ...env } });
    try {
      await until(`the one of the shell, ${how}`, runs);
      for (const folder of announceFolders(process.platform, process.env, homedir(), process.getuid!())) {
        for (const file of existsSync(folder) ? readdirSync(folder).filter((f) => f.endsWith(".ini")) : []) say(how, file, readFileSync(path.join(folder, file), "utf8").replace(/(token=).+/g, "$1…"));
      }
      const got = await useDevice({ device: { id: plainId }, user: "test" });
      const serial = got.running.name;
      const seen = got.running.open({ onFrame: () => {}, onState: () => {}, onGone: () => {} });
      await until(`the one of the shell to have started, ${how}`, () => seen.ready, 300_000);
      say(`from a shell, ${how}: it can be used, as ${serial}`);
      got.leave();
      await stopDevices();
      // It is not Agetor's to end.
      expect(inShell.exitCode).toBeNull();
      expect(await runs()).toBe(true);
      await until("it to be ended", async () => (await Bun.spawn([sdk.adb, "-s", serial, "emu", "kill"], { stdio: ["ignore", "ignore", "ignore"] }).exited) === 0);
      // At once, as an agent might: it is waited for the other one to be gone.
      const { running } = await useDevice({ device: { id: plainId }, user: "test" });
      const one = running.open({ onFrame: () => {}, onState: () => {}, onGone: () => {} });
      const { grpc: line, shell: its_ } = await emulatorOf(plainAvd);
      let before_ = "";
      await until("it to have started here", async () => {
        const [status, facts] = await Promise.all([line.call("getStatus"), its_.run("getprop sys.boot_completed; getprop dev.bootcomplete; service check window; pidof system_server; cat /proc/uptime").catch(String)]);
        const now_ = `${one.ready} ${status.int(3)} ${facts.replaceAll("\n", " | ")}`;
        if (now_.replace(/[\d.]+ [\d.]+ \| $/, "") !== before_) say("its start", now_);
        before_ = now_.replace(/[\d.]+ [\d.]+ \| $/, "");
        return one.ready && /found/.test(facts) && !/not found/.test(facts);
      }, 300_000);
      const its = await (await emulatorOf(plainAvd)).shell.run("wm size; wm density");
      say("a plain one opens here", running.name, its);
      expect(its).toContain(`${plainAvd.width}x${plainAvd.height}`);
      expect(its).toContain(String(plainAvd.density));
      await stopDevices();
      await until("its end in the list", async () => !(await runs()));
    } finally {
      inShell.kill();
    }
  }

  const { running } = await useDevice({ device: { id, fresh: true }, user: "test" });
  const one = running.open({ onFrame: () => {}, onState: () => {}, onGone: () => {} });
  await until("the fresh one to have started", () => one.ready, 300_000);
  say("a fresh one has started", running.name);
  const files = path.join(DATA_DIR, "devices", "fresh");
  expect(readdirSync(files)).toHaveLength(2);
  await stopDevices();
  await until("its files to be deleted", () => readdirSync(files).length === 0, 120_000);
  say("it is deleted");
}, 900_000);
