// Agetor's own browser over a real Chrome, on whichever system this runs.

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { closeSync, fstatSync, mkdtempSync, openSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type BrowserAsk, type BrowserClientMessage, type BrowserDownload, type BrowserFrame, type BrowserOwner, type BrowserPicked, type BrowserPin, type BrowserProfile, type BrowserSpot, type BrowserTab, INCOGNITO, unpackBrowserFrame } from "../../shared/browser.ts";
import { rmTestDataDir, snapshotTestEnv } from "../test-data-dir.ts";
import { CdpConnection } from "./cdp.ts";
import { findBrowser } from "./find.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "AGETOR_BROWSER_BIN"]);
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-browser-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;

const PAGES: Record<string, string> = {
  "/who": `<script>
      document.title = /who=(\\w+)/.exec(document.cookie)?.[1] ?? "nobody";
      if (location.hash) { document.cookie = "who=" + location.hash.slice(1) + "; max-age=9999"; }
    </script><a href="/who" target="_blank" style="position:absolute;left:20px;top:200px;width:100px;height:30px">New</a>`,
  "/": `<title>Shop</title><h1>Shop</h1><a id="next" href="/cart" style="position:absolute;left:20px;top:100px;width:100px;height:30px">Cart</a>
    <a href="/cart" target="_blank" style="position:absolute;left:20px;top:200px;width:100px;height:30px">New</a>`,
  "/pay": `<title>Pay</title><style>body { margin: 0; height: 3000px } iframe, #card, #host { position: absolute; left: 20px }</style>
    <div id="card" style="top:1020px;width:300px;height:100px;background:rgb(1, 2, 3)"><button class="pay big" style="margin:0;width:120px;height:40px">Pay $54.00</button><button>Later</button><input value="4111 1111" placeholder="Card number" style="display:block;width:200px;height:30px;border:0;background:#fff;color:#000"></div>
    <div id="host" style="top:1200px;width:200px;height:40px"></div>
    <iframe style="top:1300px;width:200px;height:60px;border:5px solid" srcdoc="<body style='margin:0'><a href='/x' style='display:block;height:30px'>Terms</a>"></iframe>
    <script>
      host.attachShadow({ mode: "open" }).innerHTML = "<button style='width:100px;height:30px'>Inside</button>";
      function Checkout() {} function Shop() {}
      document.querySelector(".pay")["__reactFiber$x"] = { type: "button", _debugOwner: null, return: { type: Checkout, _debugOwner: null, _debugSource: { fileName: "/w/app/src/Checkout.tsx", lineNumber: 7 }, return: { type: Shop, _debugOwner: null } } };
      scrollTo(0, 1000);
      frames[0].addEventListener("load", () => { document.title = "Pay now" });
      setTimeout(() => { document.title = "Pay now" }, 300);
    </script>`,
  "/popup": `<title>Popup</title><button id="b" style="position:absolute;left:20px;top:20px;width:100px;height:30px">Receipt</button>
    <script>b.onclick = () => window.open(URL.createObjectURL(new Blob(["<title>Receipt</title>"], { type: "text/html" })))</script>`,
  "/renamed": `<title>First</title><script>setTimeout(() => {
      document.documentElement.innerHTML = "<head><title>Second</title></head>";
      setTimeout(() => { document.title = "Third" }, 300);
    }, 300)</script>`,
  "/cart": `<title>Cart</title><body style="margin:0"><input id="i" style="position:absolute;left:20px;top:20px;width:200px;height:30px">
    <select id="s" style="position:absolute;left:20px;top:100px;width:100px;height:30px"><optgroup label="Small"><option>S<option disabled>M</optgroup><option>L</select>
    <input type="file" id="f" style="position:absolute;left:20px;top:200px;width:200px;height:30px">
    <button id="b" onclick="document.title = confirm('Sure?') ? 'yes' : 'no'" style="position:absolute;left:20px;top:300px;width:100px;height:30px">Ask</button>
    <script>
      s.onchange = () => { document.title = "size " + s.value };
      f.onchange = () => { document.title = "file " + f.files[0].name };
      i.oninput = () => { document.title = "typed " + i.value };
    </script>`,
};

/** Made for this test. Nobody signed it, so no browser trusts it. */
const CERTIFICATE = {
  key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgIoq8D5KUpHQ6Vl5B
zhng1mcSw5cGBiWnD3krYRcZ/xahRANCAAQL6X1+V8hQDYb0r33Gl9ked5kPkrXy
OXghRRnVwMVrR8586Ew+daGFo07rog3X6dTsMFCPTbSgQzxaVBD9Dk89
-----END PRIVATE KEY-----`,
  cert: `-----BEGIN CERTIFICATE-----
MIIBhDCCASmgAwIBAgIUcSEzFHVIlSO5rFgesC0fcHgw6EEwCgYIKoZIzj0EAwIw
FjEUMBIGA1UEAwwLYWdldG9yIHRlc3QwIBcNMjYxMjI2MjEwNTE3WhgPMjEyNjEy
MDIyMTA1MTdaMBYxFDASBgNVBAMMC2FnZXRvciB0ZXN0MFkwEwYHKoZIzj0CAQYI
KoZIzj0DAQcDQgAEC+l9flfIUA2G9K99xpfZHneZD5K18jl4IUUZ1cDFa0fOfOhM
PnWhhaNO66IN1+nU7DBQj020oEM8WlQQ/Q5PPaNTMFEwHQYDVR0OBBYEFL2RiLVd
emQIUT65XLqDma7Q2IlcMB8GA1UdIwQYMBaAFL2RiLVdemQIUT65XLqDma7Q2Ilc
MA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSQAwRgIhAL4ZVLYwVE7vYV5q
bCmldkgbAKmTUEvVdCGmiWHo9W4KAiEAgTWnl7SAhRUfH98s6TBKddifK7cJ4wJf
j86jB6w9dUg=
-----END CERTIFICATE-----`,
};

let site: ReturnType<typeof Bun.serve>;
let at: (page: string) => string;
let mod: typeof import("./tabs.ts");
let browser: typeof import("./profiles.ts");
let browsers: typeof import("./browsers.ts");
let db: typeof import("../db.ts");
const OWNER: BrowserOwner = { kind: "crew", id: null };

/** What a Chrome was asked and has not answered: said when a test waits in vain. */
const unanswered = new Set<{ method: string }>();
const realSend = CdpConnection.prototype.send;
/** Whether the page that was opened last was drawn. */
let isDrawn = async () => true;
CdpConnection.prototype.send = function <T>(this: CdpConnection, method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T> {
  if (method === "Page.navigate") {
    isDrawn = async () => (await realSend.call(this, "Runtime.evaluate", { expression: "performance.getEntriesByType('paint').length > 0" }, sessionId) as { result: { value?: unknown } }).result.value === true;
  }
  const question = { method };
  unanswered.add(question);
  const answer = realSend.call(this, method, params, sessionId) as Promise<T>;
  const done = () => void unanswered.delete(question);
  answer.then(done, done);
  return answer;
};

/** The first Chrome a machine starts can take long before its first page answers: 11 s were seen on GitHub's Linux. */
console.log("BROWSER", JSON.stringify(findBrowser()));
let firstStart = 60_000;

class Screen {
  tabs: BrowserTab[] = [];
  canReopen = false;
  shown: string | null = null;
  ask: BrowserAsk | null = null;
  cursor = "";
  copied = "";
  notices: string[] = [];
  pointed: BrowserSpot | null = null;
  pins: BrowserPin[] = [];
  picked: BrowserPicked | null | undefined;
  profiles: BrowserProfile[] = [];
  standard = "";
  download: BrowserDownload | null = null;
  frames: BrowserFrame[] = [];
  panel!: import("./tabs.ts").Panel;

  static async open(owner: BrowserOwner = OWNER): Promise<Screen> {
    const s = new Screen();
    s.panel = await mod.openPanel(owner, {
      send: (m) => {
        if (m.t === "tabs") Object.assign(s, { tabs: m.tabs, canReopen: m.canReopen });
        else if (m.t === "shown") {
          s.shown = m.tab;
          s.show(m.tab);
        } else if (m.t === "ask") s.ask = m.ask;
        else if (m.t === "cursor") s.cursor = m.cursor;
        else if (m.t === "copied") s.copied = m.text;
        else if (m.t === "profiles") Object.assign(s, { profiles: m.profiles, standard: m.standard });
        else if (m.t === "download") s.download = m.download;
        else if (m.t === "pointed") s.pointed = m.at;
        else if (m.t === "picked") s.picked = m.picked;
        else if (m.t === "pins") s.pins = m.pins;
        else if (m.t === "notice") s.notices.push(m.text);
      },
      sendFrame: (bytes) => {
        s.frames.push(unpackBrowserFrame(bytes.buffer));
        queueMicrotask(() => s.say({ t: "drawn" }));
      },
    });
    return s;
  }
  say(m: BrowserClientMessage): void {
    this.panel.receive(m);
  }
  show(tab: string | null, width = 800, height = 600, scale = 1): void {
    this.say({ t: "show", tab, width, height, scale });
  }
  get tab(): BrowserTab | undefined {
    return this.tabs.find((t) => t.id === this.shown);
  }
  click(x: number, y: number): void {
    this.say({ t: "mouse", type: "move", x, y, button: "none", buttons: 0, clicks: 0, modifiers: 0 });
    this.say({ t: "mouse", type: "down", x, y, button: "left", buttons: 1, clicks: 1, modifiers: 0 });
    this.say({ t: "mouse", type: "up", x, y, button: "left", buttons: 0, clicks: 1, modifiers: 0 });
  }
  async until(what: string, check: () => unknown, ms = 15_000): Promise<void> {
    for (const end = Date.now() + ms; !check(); await Bun.sleep(20)) {
      if (Date.now() > end) throw new Error(`waited for ${what}: ${JSON.stringify({ pointed: this.pointed, tabs: this.tabs, shown: this.shown, ask: this.ask, notices: this.notices, unanswered: [...unanswered].map((q) => q.method) })}`);
    }
  }
  async visit(url: string, title: string): Promise<void> {
    this.say({ t: "open", url });
    await this.until(title, () => this.tab?.title === title && !this.tab.loading, firstStart);
    firstStart = 15_000;
    // Chrome drops the clicks and keys that a page gets before it was drawn for the first time.
    for (const end = Date.now() + 15_000; !(await isDrawn()); await Bun.sleep(20)) if (Date.now() > end) throw new Error(`${url} was not drawn`);
  }
}

// The systems CI runs on have a Chrome or an Edge: there, a browser that isn't found is a failure.
const withChrome = test.skipIf(findBrowser() === null && !process.env.CI);

beforeAll(async () => {
  site = Bun.serve({
    port: 0,
    fetch: (req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/file.zip") return new Response("zip", { headers: { "content-disposition": "attachment; filename=file.zip" } });
      const html = PAGES[pathname];
      return html ? new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }) : new Response("nothing", { status: 404 });
    },
  });
  at = (page) => `http://localhost:${site.port}${page}`;
  db = await import("../db.ts");
  browsers = await import("./browsers.ts");
  mod = await import("./tabs.ts");
  browser = await import("./profiles.ts");
});
beforeEach(async () => {
  await mod.closeBrowserOf(OWNER, { forget: true });
  db.db.run(`DELETE FROM browser_tabs`);
});
afterAll(async () => {
  CdpConnection.prototype.send = realSend;
  await browsers.stopBrowser();
  db.db.run(`DELETE FROM browser_tabs`);
  void site.stop(true);
  restoreEnv();
  rmTestDataDir(DATA_DIR);
});

const T0 = Date.now();
const log: string[] = [];
const say = (...a: unknown[]) => log.push(`${Date.now() - T0} ${a.join(" ")}`);
const wrapped = CdpConnection.prototype.send;
let conn: CdpConnection;
const targetOf = new Map<string, string>();
const frames = new Map<string, number>();
CdpConnection.prototype.send = function <T>(this: CdpConnection, method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T> {
  conn = this;
  const r = wrapped.call(this, method, params, sessionId) as Promise<T>;
  if (/creencast$|DeviceMetricsOverride|closeTarget|createTarget/.test(method)) {
    const who = (sessionId ?? String(params?.targetId ?? "")).slice(0, 4);
    say(who, method, params?.width ?? "");
    r.then(() => say(who, "  ok", method), (e: Error) => say(who, "  ERR", e.message));
  }
  return r;
};
const wasReceive = CdpConnection.prototype.receive;
CdpConnection.prototype.receive = function (text: string): void {
  const m = JSON.parse(text);
  const who = String(m.sessionId ?? "").slice(0, 4);
  if (m.method === "Target.attachedToTarget") { targetOf.set(m.params.sessionId, m.params.targetInfo.targetId); say("attached", m.params.sessionId.slice(0, 4), m.params.targetInfo.targetId.slice(0, 4)); }
  if (m.method === "Page.screencastFrame") { frames.set(m.sessionId, (frames.get(m.sessionId) ?? 0) + 1); say(who, "frame", m.params.metadata.deviceWidth, m.params.metadata.deviceHeight, m.params.data.length); }
  if (m.method === "Page.screencastVisibilityChanged") say(who, "VISIBLE", m.params.visible);
  if (/Target\.(targetDestroyed|detachedFromTarget)/.test(m.method ?? "")) say(m.method, String(m.params.sessionId ?? m.params.targetId).slice(0, 4));
  return wasReceive.call(this, text);
};
const within = <T,>(p: Promise<T>, ms = 2000): Promise<T | string> => Promise.race([p.catch((e: Error) => `ERR ${e.message}`), Bun.sleep(ms).then(() => "NO ANSWER")]);

const VARIANTS = ["switch", "close", "others", "double", "full"];
for (const variant of [...VARIANTS, ...VARIANTS]) {
  test(`DIAG ${variant}`, async () => {
    log.length = 0;
    const s = await Screen.open();
    const wh = [559, 603, 1] as const;
    const real = s.show.bind(s);
    s.show = (tab) => real(tab, ...wh);
    const ids = new Set(targetOf.keys());
    s.say({ t: "open", url: at("/") });
    await s.until("shop", () => s.tab?.title === "Shop", 60_000);
    await Bun.sleep(700);
    const first = s.shown!;
    const session = ([...targetOf.keys()].find((k) => !ids.has(k) && (frames.get(k) ?? 0) > 0) ?? [...targetOf.keys()].at(-1))!;
    say("the first is", session.slice(0, 4), "frames", frames.get(session) ?? 0);
    if (variant === "double" || variant === "full") { s.say({ t: "duplicate", tab: first }); await Bun.sleep(900); }
    if (variant === "full") { s.shown = null; s.show(null); await Bun.sleep(500); }
    if (variant !== "double") { s.say({ t: "open", url: at("/cart") }); await s.until("cart", () => s.tab?.title === "Cart"); await Bun.sleep(900); }
    if (variant === "full") { const cart = s.shown; s.shown = null; s.show(null); await Bun.sleep(500); s.shown = cart; s.show(cart); await Bun.sleep(900); }
    const others = s.tabs.filter((t) => t.id !== first).map((t) => t.id);
    const before = frames.get(session) ?? 0;
    say("-- now", variant);
    if (variant === "switch") { s.shown = first; s.show(first); }
    else if (variant === "close") s.say({ t: "close", tab: s.shown! });
    else s.say({ t: "closeOthers", tab: first, others });
    const had = s.frames.filter((f) => f.tab === first).length; const came = () => s.frames.filter((f) => f.tab === first).length > had;
    for (const end = Date.now() + 6000; !came() && Date.now() < end; ) await Bun.sleep(20);
    say("RESULT", variant, came() ? "came" : "LOST", "after", Date.now() - T0 - Number(log.findLast((l) => l.includes("-- now"))!.split(" ")[0]), "ms", s.frames.at(-1)?.width, s.frames.at(-1)?.height);
    if (!came()) {
      const target = targetOf.get(session)!;
      const ask = async (method: string, params: Record<string, unknown> = {}, root = false) => {
        const had = frames.get(session) ?? 0;
        const got = await within(wrapped.call(conn, method, params, root ? undefined : session) as Promise<unknown>);
        await Bun.sleep(800);
        say("TRY", method, JSON.stringify(params).slice(0, 90), "->", JSON.stringify(got).slice(0, 200), "frames +", (frames.get(session) ?? 0) - had);
      };
      const look = { expression: "new Promise((r) => { let n = 0; const f = () => { n++; requestAnimationFrame(f) }; f(); setTimeout(() => r(document.visibilityState + ' focus ' + document.hasFocus() + ' raf ' + n + ' ' + innerWidth + 'x' + innerHeight), 500) })", awaitPromise: true, returnByValue: true };
      await ask("Runtime.evaluate", look);
      await ask("Browser.getWindowForTarget", { targetId: target }, true);
      await ask("Page.stopScreencast"); await ask("Page.startScreencast", { format: "jpeg", quality: 85 });
      await ask("Runtime.evaluate", { expression: "document.body.style.background = 'red'" });
      await ask("Page.captureScreenshot", { format: "jpeg", quality: 10 });
      await ask("Emulation.setDeviceMetricsOverride", { width: 559, height: 604, deviceScaleFactor: 1, mobile: false });
      await ask("Target.activateTarget", { targetId: target }, true);
      await ask("Page.bringToFront");
      await ask("Page.stopScreencast"); await ask("Page.startScreencast", { format: "jpeg", quality: 85 });
      await ask("Runtime.evaluate", look);
    }
    console.log(`\n===== ${variant}\n${log.join("\n")}`);
    for (const t of s.tabs) s.say({ t: "close", tab: t.id });
    await s.until("none", () => s.tabs.length === 0);
    await Bun.sleep(300);
  }, 90_000);
}
