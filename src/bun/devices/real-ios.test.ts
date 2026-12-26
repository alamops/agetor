// The iPhone side against Xcode's own simulator and the real serve-sim. It
// needs a Mac with them, and minutes, so it runs only where it is asked for
// (.github/workflows/devices.yml):
//
//   AGETOR_REAL_IOS=<the name of a simulator, like "iPhone 17">

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir, snapshotTestEnv } from "../test-data-dir.ts";
import { type Part, PartPointer } from "./parts.ts";
import type { DeviceInput, ScreenHooks } from "./screen.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR"]);
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-real-ios-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
const name = process.env.AGETOR_REAL_IOS;

afterAll(async () => {
  if (name) await (await import("./devices.ts")).stopDevices();
  restoreEnv();
  await rmTestDataDir(DATA_DIR);
});

/** A page for its browser, which tells this test what is done on it. */
const PAGE = `<!doctype html><meta name=viewport content="width=device-width"><body style="font:30px sans-serif;margin:0">
<button id=pay style="display:block;font:inherit;padding:20px;margin:20px" onclick="tell('pressed')">Pay now</button>
<textarea id=words aria-label=Words style="font:inherit;width:80vw;height:110px;margin:20px" oninput="tell('typed ' + this.value)"></textarea>
<script>const tell = (what) => fetch('/did', { method: 'POST', body: what }); onresize = () => tell('size ' + innerWidth + ' ' + innerHeight); tell('open')</script>`;

test.skipIf(!name)("a real one: its picture, taps upright and on its side, typing, copying, and its end", async () => {
  const { findDevices, openScreen, settingsOf, stopDevices } = await import("./devices.ts");
  const { createSimulator, endSimulator, listSimulators, simctl } = await import("./simctl.ts");
  const { downloadTool, toolDownload } = await import("./tools.ts");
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

  expect([await downloadTool("serve-sim", () => {}), toolDownload().failed]).toEqual([true, null]);
  const found = (await findDevices()).find((f) => f.platform === "ios")!;
  say(`${found.devices.length} simulators`, found.missing);
  const device = found.devices.find((d) => d.name === name)!;
  expect(device).toMatchObject({ running: false });

  let frames = 0;
  let size = 0;
  let last = { width: 0, height: 0, turn: 0 };
  let gone = false;
  const hooks: ScreenHooks = {
    onFrame: (image, width, height, turn) => {
      frames++;
      size += image.length;
      last = { width, height, turn };
    },
    onState: () => {},
    onGone: () => {
      gone = true;
    },
  };
  const screen = await openScreen({ device: { id: device.id }, user: "test" }, hooks);
  const udid = device.id.slice("ios:".length);
  say("it answers", device);
  screen.show({ width: 600, height: 900, scale: 2 });
  await until("a picture", () => frames > 0, 120_000);
  say("the first picture", last);
  await until("it to have started", () => screen.ready, 400_000);
  say("it has started", screen.size);

  // What is on it and where, as a comment is told.
  const flat = (list: Part[]): Part[] => list.flatMap((p) => [p, ...flat(p.children)]);
  said = async () => {
    const { app, all } = await screen.parts();
    return [app, ...flat(all).map((p) => `${p.kind} "${p.label}" ${Object.values(p.rect).join(",")}`)].join("\n");
  };
  const on = async (label: RegExp, isWhat = /./) => {
    const { all } = await screen.parts().catch(() => ({ all: [] }));
    const rect = flat(all).find((p) => label.test(p.label) && isWhat.test(p.kind))?.rect;
    return rect && { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  };
  const tap = ({ x, y }: { x: number; y: number }) => {
    for (const type of ["down", "up"] as const) screen.input({ t: "mouse", type, x, y, button: "left", buttons: 1, clicks: 1, modifiers: 0 });
  };
  const key = (more: Partial<Extract<DeviceInput, { t: "key" }>>) => screen.input({ t: "key", down: true, key: "", code: "", keyCode: 0, text: "", modifiers: 0, location: 0, repeat: false, ...more });

  await until("the settings", async () => (await simctl(["launch", udid, "com.apple.Preferences"]).catch(() => "")) && on(/^General$/), 200_000);
  const pointer = new PartPointer(screen, name!);
  tap((await on(/^General$/))!);
  await until("what a tap opens", () => on(/^About$/));
  const about = (await on(/^About$/))!;
  say("a tap works", (await pointer.pick({ x: Math.round(about.x), y: Math.round(about.y) }))?.spot);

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

  await screen.press("turn");
  await until("its side", () => screen.landscape && last.width > last.height);
  await Bun.sleep(3000);
  // The machine it runs on can take too long for one answer.
  const { all } = await until("what is on its side", () => screen.parts().catch(() => null));
  say("on its side", last, all.map((p) => [p.kind, p.label, p.rect]));
  tap(await until("the way back on its side", () => on(/^Settings$/, /^button$/)));
  await until("what a tap goes back to", () => on(/^General$/));
  say("a tap on its side works, in an app that may not turn with it");
  await screen.press("turn");
  await until("it to stand", () => !screen.landscape && last.height > last.width);

  await screen.press("home");
  await until("its home screen", async () => !(await on(/^General$/)));
  say("home works");

  /** What the page told. Each on its way by itself, so not always in order. */
  const did: string[] = [];
  const site = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.method === "POST") did.push(await req.text());
      return req.method === "POST" ? new Response() : new Response(PAGE, { headers: { "content-type": "text/html" } });
    },
  });
  // The first start of Safari can take longer than `simctl` waits.
  await until("the page", async () => did.includes("open") || (await simctl(["openurl", udid, site.url.href]).then(() => Bun.sleep(5000), () => {}), did.includes("open")), 300_000);
  await until("its button to be pressed", async () => {
    // Safari can have a tip over the first page it shows.
    const at = (await on(/^Close$/, /^button$/)) ?? (await on(/^Pay now$/, /^button$/));
    if (at) tap(at);
    await Bun.sleep(1500);
    return did.includes("pressed");
  }, 120_000);
  say("a page is tapped");
  tap(await until("its field", () => on(/^Words$/)));
  await Bun.sleep(3000);
  screen.input({ t: "text", text: "Wall-1" });
  await until("what was typed", () => did.includes("typed Wall-1"));
  // TRIAL
  const { runTool } = await import("./simctl.ts");
  const tell = async (what: string, args: string[], input?: string) => say("DBG", what, JSON.stringify(await runTool(["/usr/bin/xcrun", ...args], input).catch((e: Error) => `ERR ${e.message}`)));
  const board = (verb: string) => ["devicectl", "device", "pasteboard", verb, "--device", udid, "--timeout", "10", "--quiet"];
  await tell("version", ["xcodebuild", "-version"]);
  await tell("devicectl copy", board("copy"), "one é");
  await tell("devicectl paste", board("paste"));
  await tell("simctl pbpaste", ["simctl", "pbpaste", udid]);
  await tell("simctl pbcopy", ["simctl", "pbcopy", udid], "two é");
  await tell("simctl pbpaste", ["simctl", "pbpaste", udid]);
  await tell("devicectl paste", board("paste"));
  let missed = "";
  screen.input({ t: "text", text: " é日" });
  await until("what can't be typed", () => did.includes("typed Wall-1 é日"), 40_000).catch(async (e: Error) => {
    missed = e.message;
    say("DBG typed until now", did.slice(-3));
    await tell("holds", ["simctl", "pbpaste", udid]);
    for (const m of [4, 2]) {
      key({ key: "v", modifiers: m });
      await Bun.sleep(6000);
      say("DBG after another paste", m, did, (await said().catch(String)).slice(0, 1500));
    }
    const at = (await on(/^Words$/))!;
    screen.input({ t: "mouse", type: "down", ...at, button: "left", buttons: 1, clicks: 1, modifiers: 0 });
    await Bun.sleep(1500);
    screen.input({ t: "mouse", type: "up", ...at, button: "left", buttons: 0, clicks: 1, modifiers: 0 });
    await Bun.sleep(4000);
    say("DBG after a long press", did, (await said().catch(String)).slice(0, 1500));
    const paste = await on(/^Paste$/);
    if (paste) tap(paste);
    await Bun.sleep(4000);
    say("DBG after its Paste", did, (await said().catch(String)).slice(0, 1500));
  });
  key({ key: "a", modifiers: 4 });
  await Bun.sleep(1000);
  await until("the copied text", async () => /Wall-1/.test(await screen.copy(false)), 40_000).catch(async (e: Error) => (missed += e.message, say("DBG copied", await screen.copy(false).catch(String))));
  say("typing and copying work");

  did.length = 0;
  await screen.press("turn");
  await until("the page to turn", () => did.some((d) => /^size (\d+) (\d+)$/.test(d) && Number(d.split(" ")[1]) > Number(d.split(" ")[2])));
  await Bun.sleep(3000);
  tap(await until("its button on its side", () => on(/^Pay now$/, /^button$/)));
  await until("it to be pressed there", () => did.includes("pressed"));
  say("a tap on its side works, in an app that turns with it", last);
  await screen.press("turn");
  await site.stop(true);

  const use = { device: { id: device.id }, user: "test" };
  say("as it is", await settingsOf(use));
  const wanted = { dark: true, text: "largest" as const, place: { latitude: 48.8584, longitude: 2.2945 } };
  expect(await settingsOf(use, wanted)).toEqual(wanted);
  expect(await settingsOf(use, { place: null })).toEqual({ ...wanted, place: null });
  say("it can be set");

  await stopDevices();
  await until("its end", () => gone);
  await until("that it is off", async () => (await listSimulators()).some((d) => d.udid === udid && !d.running));
  say("it ended");
  const fresh = await createSimulator((await listSimulators()).find((d) => d.udid === udid)!);
  expect(await simctl(["list", "devices"])).toContain(fresh);
  await endSimulator(fresh);
  expect(await simctl(["list", "devices"])).not.toContain(fresh);
  say("a fresh one is made and deleted");
  expect(missed).toBe("");
}, 900_000);
