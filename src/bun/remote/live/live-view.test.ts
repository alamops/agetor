// The live view over a real Chrome: what the phone is sent, what it does, and
// whose size a page has when the computer shows it too.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LiveMessages } from "@agetor/remote-protocol/live";
import { encodeMessage } from "@agetor/remote-protocol/messages";
import type { BrowserOwner, BrowserTab } from "../../../shared/browser.ts";
import { findBrowser } from "../../browser/find.ts";
import { canPlantDevices, plantIos, TEST_IPHONE } from "../../../test-devices.ts";
import { rmTestDataDir, snapshotTestEnv } from "../../test-data-dir.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "AGETOR_BROWSER_BIN", "AGETOR_XCRUN_BIN", "ANDROID_HOME", "ANDROID_USER_HOME"]);
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-live-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
const iphone = canPlantDevices ? plantIos(path.join(DATA_DIR, "planted")) : null;
if (iphone) Object.assign(process.env, iphone.env);

const PAGES: Record<string, string> = {
  "/": `<title>Shop</title><meta name="viewport" content="width=device-width"><body style="margin:0;height:4000px;font:16px sans-serif">
    <input id="i" style="position:absolute;left:20px;top:20px;width:200px;height:30px;caret-color:transparent;outline:0">
    <button onclick="document.title = confirm('Sure?') ? 'yes' : 'no'" style="position:absolute;left:20px;top:80px;width:100px;height:30px">Ask</button>
    <a href="/next" target="_blank" style="position:absolute;left:20px;top:140px;width:100px;height:30px">New</a>
    <div ondblclick="document.title = 'twice'" style="position:absolute;left:20px;top:200px;width:100px;height:30px">Twice</div>
    <div style="position:absolute;top:300px;left:20px;right:20px">${"Words that make a page. ".repeat(80)}</div>
    <script>i.oninput = () => { document.title = "typed " + i.value }; i.onkeydown = (e) => { if (e.key === "Enter") document.title = "sent " + i.value }; onscroll = () => { document.title = "scrolled" }</script>`,
  "/ticks": "<title>tick</title><script>setInterval(() => { document.title = document.title === 'tick' ? 'tock' : 'tick' }, 20)</script>",
  "/next": "<title>Next</title><p>Next",
};

let site: ReturnType<typeof Bun.serve>;
let at: (page: string) => string;
let mod: typeof import("./live-view.ts");
let browserTabs: typeof import("../../browser/tabs.ts");
let browsers: typeof import("../../browser/browsers.ts");
let db: typeof import("../../db.ts");
const OWNER: BrowserOwner = { kind: "crew", id: null };

type State = Omit<LiveMessages["live-state"], "live">;
type Picture = Omit<LiveMessages["live-picture"], "live">;

/** A phone that has pictures drawn as soon as they come, unless it is slow. */
class Phone {
  state: State = { shows: 0, tabs: [], shown: null, ask: null, typing: false };
  pictures: Picture[] = [];
  notes: string[] = [];
  devices: LiveMessages["live-devices"]["systems"] = [];
  unlocked = true;
  waiting = 0;
  slow = false;
  isGone = false;
  shows = 0;
  states = 0;
  view!: import("./live-view.ts").LiveView;

  static async open(owner = OWNER): Promise<Phone> {
    const p = new Phone();
    p.view = await mod.LiveView.open(owner, { name: "Ana's iPhone", mayTurn: () => p.unlocked, gone: () => (p.isGone = true) }, {
      waiting: () => p.waiting,
      send: (type, body) => {
        // The session refuses what its own checks do.
        encodeMessage(type, { live: "v", ...body });
        if (type === "live-state") [p.state, p.states] = [body as unknown as State, p.states + 1];
        if (type === "live-devices") p.devices = (body as unknown as LiveMessages["live-devices"]).systems;
        if (type === "live-note") p.notes.push((body as unknown as { text: string }).text);
        if (type === "live-picture") {
          p.pictures.push(body as unknown as Picture);
          if (!p.slow) queueMicrotask(() => p.view.drawn((body as unknown as Picture).n));
        }
      },
    });
    return p;
  }
  get tab() {
    return this.state.tabs.find((t) => t.id === this.state.shown);
  }
  show(tab = this.state.shown, wide = false): void {
    this.view.show({ n: ++this.shows, tab, width: 390, height: 700, scale: 3, wide });
  }
  async until(what: string, check: () => unknown, ms = 15_000): Promise<void> {
    for (const end = Date.now() + ms; !check(); await Bun.sleep(20)) {
      if (Date.now() > end) throw new Error(`waited for ${what}: ${JSON.stringify({ ...this.state, notes: this.notes, pictures: this.pictures.map(({ bytes, ...p }) => ({ ...p, bytes: bytes.length })).slice(-5) })}`);
    }
  }
  async visit(page: string, title: string): Promise<void> {
    this.show(null);
    this.view.act({ kind: "open", address: at(page) });
    await this.until(title, () => this.tab?.title === title && !this.tab.loading, 60_000);
    await this.until("a picture of it", () => this.last && isWhole(this.last));
    await this.still();
  }
  get last(): Picture | undefined {
    return this.pictures.filter((p) => p.tab === this.state.shown).at(-1);
  }
  /** No picture came for a while. */
  async still(): Promise<void> {
    for (let n = -1; n !== this.pictures.length; await Bun.sleep(700)) n = this.pictures.length;
  }
}
const isWhole = (p: Picture) => p.x === 0 && p.y === 0 && p.partWidth === p.across && p.partHeight === p.down;

const withChrome = test.skipIf(findBrowser() === null && !process.env.CI);

beforeAll(async () => {
  site = Bun.serve({ port: 0, fetch: (req) => new Response(PAGES[new URL(req.url).pathname], { headers: { "content-type": "text/html; charset=utf-8" } }) });
  at = (page) => `http://localhost:${site.port}${page}`;
  db = await import("../../db.ts");
  browsers = await import("../../browser/browsers.ts");
  browserTabs = await import("../../browser/tabs.ts");
  mod = await import("./live-view.ts");
});
afterAll(async () => {
  await browserTabs.closeBrowserOf(OWNER, { forget: true });
  await (await import("../../devices/devices.ts")).stopDevices();
  await browsers.stopBrowser();
  db.db.run(`DELETE FROM browser_tabs`);
  void site.stop(true);
  restoreEnv();
  rmTestDataDir(DATA_DIR);
});

withChrome("a page is as large as the phone, and only what changes on it is sent", async () => {
  const p = await Phone.open();
  await p.visit("/", "Shop");
  const whole = p.pictures.find(isWhole)!;
  expect(whole).toMatchObject({ width: 390, height: 700, across: 780, down: 1400 });
  expect(new TextDecoder().decode(whole.bytes.subarray(8, 12))).toBe("WEBP");
  // It was rough first, and is sharp now.
  expect(p.pictures.length).toBeGreaterThan(1);
  expect(p.last!.bytes.length).toBeGreaterThan(whole.bytes.length);

  p.view.act({ kind: "tap", tab: p.state.shown!, x: 100, y: 35 });
  await p.until("the keyboard", () => p.state.typing);
  p.pictures = [];
  p.view.act({ kind: "text", tab: p.state.shown!, text: "Tea" });
  await p.until("the text", () => p.tab?.title === "typed Tea" && p.pictures.length > 0);
  expect(p.pictures.at(-1)!.partWidth).toBeLessThan(420);
  expect(p.pictures.at(-1)!.partHeight).toBeLessThan(80);
  expect(p.pictures.at(-1)!.bytes.length).toBeLessThan(5000);
  p.view.act({ kind: "key", tab: p.state.shown!, key: "Backspace" });
  await p.until("a letter less", () => p.tab?.title === "typed Te");
  p.view.act({ kind: "key", tab: p.state.shown!, key: "Enter" });
  await p.until("Enter", () => p.tab?.title === "sent Te");
  p.view.act({ kind: "tap", tab: p.state.shown!, x: 50, y: 210 });
  p.view.act({ kind: "tap", tab: p.state.shown!, x: 50, y: 210 });
  await p.until("a double tap", () => p.tab?.title === "twice");
  await p.until("no keyboard", () => !p.state.typing);
  p.view.act({ kind: "scroll", tab: p.state.shown!, x: 100, y: 400, dx: 0, dy: 500 });
  await p.until("the page to scroll", () => p.tab?.title === "scrolled");
  p.view.close();
}, 90_000);

withChrome("the phone sets the pace, and gets the newest", async () => {
  const p = await Phone.open();
  await p.visit("/", "Shop");
  p.view.act({ kind: "tap", tab: p.state.shown!, x: 100, y: 35 });
  await p.until("the keyboard", () => p.state.typing);
  await p.still();
  p.slow = true;
  p.pictures = [];
  for (const letter of "abcdefgh") {
    p.view.act({ kind: "text", tab: p.state.shown!, text: letter });
    await Bun.sleep(120);
  }
  await p.until("the text", () => p.tab?.title === "typed abcdefgh");
  await Bun.sleep(300);
  expect(p.pictures).toHaveLength(2);
  p.waiting = 1_000_000;
  p.view.drawn(p.pictures[1]!.n);
  await Bun.sleep(300);
  expect(p.pictures).toHaveLength(2);
  p.waiting = 0;
  p.slow = false;
  await p.until("the rest", () => p.pictures.length === 3);
  expect(p.pictures[2]!.partWidth).toBeGreaterThan(40);
  p.view.close();
}, 90_000);

withChrome("what a page asks is asked on the phone, and what it opens comes to it while it is unlocked", async () => {
  const p = await Phone.open();
  await p.visit("/", "Shop");
  p.view.act({ kind: "tap", tab: p.state.shown!, x: 60, y: 95 });
  await p.until("the question", () => p.state.ask?.kind === "dialog");
  expect(p.state.ask).toMatchObject({ type: "confirm", message: "Sure?" });
  p.view.act({ kind: "answer", ask: p.state.ask!.id, accept: true, choice: null, text: null });
  await p.until("the answer", () => p.tab?.title === "yes" && p.state.ask === null);
  const first = p.state.shown;
  p.unlocked = false;
  p.view.act({ kind: "tap", tab: p.state.shown!, x: 40, y: 150 });
  await p.until("the new tab", () => p.state.tabs.some((t) => t.title === "Next"));
  expect(p.state.shown).toBe(first);
  p.unlocked = true;
  p.view.act({ kind: "tap", tab: p.state.shown!, x: 40, y: 150 });
  await p.until("the new tab to be shown", () => p.tab?.title === "Next" && p.last?.tab === p.state.shown);
  p.view.act({ kind: "go", tab: p.state.shown!, address: "file:///etc/passwd" });
  expect(p.notes).toEqual(["Only http and https addresses open here."]);
  p.view.close();
}, 90_000);

withChrome("the computer's size comes first, and it says on which phone a tab is", async () => {
  let p = await Phone.open();
  await p.visit("/", "Shop");
  const id = p.state.shown!;
  await p.until("the phone's choice", () => p.state.shows === p.shows);
  p.view.close();
  let tabs: BrowserTab[] = [];
  const panel = await browserTabs.openPanel(OWNER, { send: (m) => m.t === "tabs" && (tabs = m.tabs), sendFrame: () => panel.receive({ t: "drawn" }) });
  panel.receive({ t: "show", tab: id, width: 1000, height: 600, scale: 1 });
  await p.until("the tab", () => tabs.find((t) => t.id === id)?.phone === null);
  p = await Phone.open();
  p.show(id);
  await p.until("the phone's name", () => tabs.find((t) => t.id === id)?.phone === "Ana's iPhone");
  await p.until("the computer's size", () => p.last?.width === 1000);
  p.show();
  await p.still();
  expect(p.last).toMatchObject({ width: 1000, height: 600 });
  panel.close();
  await p.until("the phone's size", () => p.last?.width === 390);
  p.show(id, true);
  await p.until("the size of a computer", () => p.last?.width === 1280 && p.last.across === 1600);
  p.view.close();
  const again = await browserTabs.openPanel(OWNER, { send: (m) => m.t === "tabs" && (tabs = m.tabs), sendFrame: () => {} });
  await p.until("no phone", () => tabs.find((t) => t.id === id)?.phone === null);
  again.close();
}, 90_000);

withChrome("a page that is never still can't fill the way, and the newest state comes when it is free", async () => {
  const p = await Phone.open();
  await p.visit("/ticks", "tick");
  p.waiting = 1_000_000;
  await Bun.sleep(100);
  const before = p.states;
  await Bun.sleep(600);
  expect(p.states).toBe(before);
  p.waiting = 0;
  await p.until("a state", () => p.states > before);
  p.view.close();
}, 90_000);

withChrome("a view ends with its task, and opens nothing afterwards", async () => {
  const owner: BrowserOwner = { kind: "task", id: "deleted" };
  const p = await Phone.open(owner);
  await p.visit("/next", "Next");
  await browserTabs.closeBrowserOf(owner, { forget: true });
  expect(p.isGone).toBe(true);
  p.view.act({ kind: "open", address: at("/") });
  await Bun.sleep(300);
  expect(p.state.tabs.filter((t) => t.title === "Shop")).toEqual([]);
  p.view.close();
}, 90_000);

test.skipIf(!iphone || (findBrowser() === null && !process.env.CI))("a simulator is one more tab, which takes a finger as it is", async () => {
  iphone!.plantTool((await import("../../db-path.ts")).dataDir);
  const p = await Phone.open();
  p.show(null);
  p.view.act({ kind: "devices" });
  await p.until("the devices", () => p.devices.length > 0);
  const found = p.devices.find((s) => s.platform === "ios")!;
  expect(found).toMatchObject({ missing: null, devices: [{ id: `ios:${TEST_IPHONE}`, name: "Test iPhone", os: "iOS 26.5", running: false }, {}] });
  p.view.act({ kind: "device", device: found.devices[0]!.id, fresh: false });
  await p.until("a picture", () => p.last?.width === 400);
  expect(p.tab).toMatchObject({ title: "Test iPhone", accounts: null, problem: null, device: { platform: "ios", os: "iOS 26.5", buttons: ["home", "turn"] } });
  expect(p.last).toMatchObject({ width: 400, height: 800 });

  const { done } = iphone!;
  const since = async (work: () => void, lines: number) => {
    const before = done().length;
    work();
    await p.until(`${lines} lines after ${before}`, () => done().length >= before + lines);
    return done().slice(before);
  };
  expect(await since(() => {
    p.view.act({ kind: "touch", tab: p.state.shown!, phase: "down", x: 200, y: 250 });
    p.view.act({ kind: "touch", tab: p.state.shown!, phase: "move", x: 200, y: 260 });
    p.view.act({ kind: "touch", tab: p.state.shown!, phase: "up", x: 200, y: 260 });
  }, 3)).toEqual(["begin 0.5,0.313", "move 0.5,0.325", "end 0.5,0.325"]);
  expect(await since(() => p.view.act({ kind: "text", tab: p.state.shown!, text: "h" }), 2)).toEqual(["down b", "up b"]);
  expect(await since(() => p.view.act({ kind: "key", tab: p.state.shown!, key: "Enter" }), 2)).toEqual(["down 28", "up 28"]);
  p.view.act({ kind: "press", tab: p.state.shown!, button: "turn" });
  // Upright, whichever way the glass is held.
  await p.until("a turned picture", () => p.last?.width === 800 && p.last.across > p.last.down);

  // A finger that is down is lifted when another tab comes, and touches the phone still sends are not for that one.
  const device = p.state.shown!;
  const lifted = await since(() => {
    p.view.act({ kind: "touch", tab: device, phase: "down", x: 600, y: 100 });
    p.view.act({ kind: "open", address: at("/") });
  }, 2);
  expect(lifted.map((line) => line.split(" ")[0])).toEqual(["begin", "end"]);
  await p.until("the page", () => p.tab?.title === "Shop" && !p.tab.loading);
  p.view.act({ kind: "touch", tab: device, phase: "up", x: 600, y: 100 });
  p.view.act({ kind: "tap", tab: device, x: 100, y: 35 });
  p.view.act({ kind: "text", tab: device, text: "secret" });
  await Bun.sleep(400);
  expect(p.state.typing).toBe(false);
  expect(p.tab?.title).toBe("Shop");
  p.show(device);
  await p.until("the device again", () => p.state.shown === device);

  // And when the view ends.
  expect((await since(() => {
    p.view.act({ kind: "touch", tab: p.state.shown!, phase: "down", x: 600, y: 100 });
    p.view.close();
  }, 2)).map((line) => line.split(" ")[0])).toEqual(["begin", "end"]);
}, 60_000);
