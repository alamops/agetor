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

withChrome("a page is shown, followed through its links, and gone back from", async () => {
  const s = await Screen.open();
  await s.visit(at("/"), "Shop");
  await s.until("a picture", () => s.frames.length > 0);
  expect(s.frames.at(-1)).toMatchObject({ tab: s.shown!, width: 800, height: 600 });
  expect([...s.frames.at(-1)!.image.subarray(0, 2)]).toEqual([0xff, 0xd8]);
  s.click(40, 110);
  await s.until("the link", () => s.tab?.url === at("/cart") && s.tab.canGoBack);
  expect(s.tab?.canGoForward).toBe(false);
  s.say({ t: "history", tab: s.shown!, to: "back" });
  await s.until("the page before", () => s.tab?.title === "Shop" && s.tab.canGoForward && !s.tab.canGoBack);
  s.panel.close();
}, 90_000);

withChrome("a page that gets a new head can still rename itself", async () => {
  const s = await Screen.open();
  s.say({ t: "open", url: at("/renamed") });
  await s.until("the last name", () => s.tab?.title === "Third" && !s.tab.loading);
  s.panel.close();
}, 40_000);

withChrome("a certificate that isn't trusted is passed for its own site alone", async () => {
  const secure: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    tls: CERTIFICATE,
    fetch: (req) => new Response(`<title>${new URL(req.url).hostname}</title><a href="https://localhost:${secure.port}/#there" style="position:absolute;left:20px;top:100px;width:100px;height:30px">Other</a>
      <script>if (location.hash === "#ask") fetch("https://localhost:${secure.port}/", { mode: "no-cors" }).then(() => { document.title = "reached it" }, () => { document.title = "kept from it" })</script>`, { headers: { "content-type": "text/html", connection: "close" } }),
  });
  try {
    const s = await Screen.open();
    const [first, other] = [`https://127.0.0.1:${secure.port}/`, `https://localhost:${secure.port}/#there`];
    const refused = (url: string) => () => s.tab?.problem?.kind === "certificate" && s.tab.url === url && !s.tab.loading;
    s.say({ t: "open", url: first });
    await s.until("the certificate to be refused", refused(first));
    s.say({ t: "trust", tab: s.shown! });
    await s.until("the page", () => s.tab?.title === "127.0.0.1" && !s.tab.problem && !s.tab.loading);
    // Neither what this page asks of another site, nor a link there.
    s.say({ t: "go", tab: s.shown!, url: `${first}?again#ask` });
    await s.until("the request to be refused", () => s.tab?.title === "kept from it" && !s.tab.loading);
    s.click(40, 110);
    await s.until("the other site to be refused", refused(other));
    s.say({ t: "history", tab: s.shown!, to: "back" });
    await s.until("the page before", () => s.tab?.url === `${first}?again#ask` && !s.tab.problem);
    s.say({ t: "go", tab: s.shown!, url: other });
    await s.until("the other site to be refused again", refused(other));
    s.say({ t: "trust", tab: s.shown! });
    await s.until("the other site", () => s.tab?.title === "localhost" && !s.tab.problem);
    // Another tab knows nothing of it.
    s.say({ t: "open", url: first });
    await s.until("a new tab to refuse it", () => s.tabs.length === 2 && refused(first)());
    s.panel.close();
  } finally {
    await secure.stop(true);
  }
}, 60_000);

withChrome("a site whose certificate isn't trusted is one more page to the user, over a page that still loads too", async () => {
  const link = (to: string, more = "") => `<a href="${to}" ${more} style="position:absolute;left:20px;top:100px;width:100px;height:30px">There</a>`;
  const held = Promise.withResolvers<void>();
  const secure: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    tls: CERTIFICATE,
    fetch: async (req) => {
      const { hostname, pathname } = new URL(req.url);
      if (pathname === "/held") await held.promise;
      const other = `https://localhost:${secure.port}/there`;
      const body = { "/loading": `${link(other)}<img src="/held">`, "/popup": link("/new", 'target="_blank"') }[pathname] ?? "";
      return new Response(`<title>${hostname}${pathname}</title>${body}`, { headers: { "content-type": "text/html", connection: "close" } });
    },
  });
  try {
    const s = await Screen.open();
    const [a, b] = [`https://127.0.0.1:${secure.port}`, `https://localhost:${secure.port}`];
    const refused = (url: string) => () => s.tab?.problem?.kind === "certificate" && s.tab.url === url && !s.tab.loading;
    const shown = (title: string) => () => s.tab?.title === title && s.tab.problem === null;
    const move = (to: "back" | "forward" | "reload") => s.say({ t: "history", tab: s.shown!, to });
    s.say({ t: "open", url: `${b}/first` });
    await s.until("the first site to be refused", refused(`${b}/first`));
    s.say({ t: "go", tab: s.shown!, url: `${a}/loading` });
    await s.until("the second one to be refused", refused(`${a}/loading`));
    s.say({ t: "trust", tab: s.shown! });
    await s.until("the page that loads and loads", shown("127.0.0.1/loading"));
    await Bun.sleep(300);
    s.click(40, 110);
    await s.until("the link to be refused", refused(`${b}/there`));
    await s.until("a way back alone", () => s.tab?.canGoBack === true && !s.tab.canGoForward);
    // The page beneath is still there.
    move("back");
    await s.until("the page before", () => shown("127.0.0.1/loading")() && s.tab?.url === `${a}/loading`);
    held.resolve();
    move("back");
    await s.until("the one before that, refused again", refused(`${b}/first`));
    // Chrome is asked for the history after that.
    await s.until("nothing before it", () => s.tab?.canGoBack === false && s.tab.canGoForward);
    move("forward");
    await s.until("the page again", () => shown("127.0.0.1/loading")() && s.tab?.canGoBack === true);

    // A tab of its own, and Chrome shows its own page about it there.
    s.say({ t: "go", tab: s.shown!, url: `${a}/popup` });
    await s.until("the page with the other link", () => shown("127.0.0.1/popup")() && !s.tab?.loading);
    await Bun.sleep(300);
    s.click(40, 110);
    await s.until("the new tab to refuse it", () => s.tabs.length === 2 && refused(`${a}/new`)());
    s.say({ t: "trust", tab: s.shown! });
    await s.until("the page in the new tab", shown("127.0.0.1/new"));
    s.panel.close();
  } finally {
    held.resolve();
    await secure.stop(true);
  }
}, 60_000);

withChrome("every frame and worker of a page hears the same name for the browser, and none that says it has no window", async () => {
  const heard = new Map<string, string>();
  const tell = (who: string) => `fetch("/heard?${who}", { method: "POST", body: JSON.stringify([navigator.userAgent, navigator.userAgentData?.brands ?? null]) });`;
  const names: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const { pathname, search } = new URL(req.url);
      if (pathname === "/heard") heard.set(search.slice(1), await req.text());
      else if (pathname !== "/favicon.ico") heard.set(`request for ${pathname}`, req.headers.get("user-agent") ?? "");
      const js = (code: string) => new Response(code, { headers: { "content-type": "text/javascript" } });
      if (pathname === "/worker.js") return js(tell("worker"));
      if (pathname === "/service.js") return js(tell("service"));
      const html = pathname === "/frame"
        ? `<script>${tell("frame")} new Worker("/worker.js")</script>`
        : `<title>Names</title><script>${tell("page")} navigator.serviceWorker.register("/service.js"); if (screen.width < innerWidth || screen.height < innerHeight) document.title = "a screen smaller than the page"</script><iframe src="http://127.0.0.1:${names.port}/frame"></iframe>`;
      return new Response(html, { headers: { "content-type": "text/html" } });
    },
  });
  try {
    const s = await Screen.open();
    await s.visit(`http://localhost:${names.port}/`, "Names");
    await s.until("all of them", () => ["page", "frame", "worker", "service"].every((who) => heard.has(who)));
    const [name] = JSON.parse(heard.get("page")!) as [string];
    expect(name).toContain("Chrome/");
    for (const [who, said] of heard) {
      expect(`${who}: ${said}`).not.toContain("Headless");
      expect(`${who}: ${said}`).toBe(`${who}: ${who.startsWith("request") ? name : heard.get("page")}`);
    }
    s.panel.close();
  } finally {
    await names.stop(true);
  }
}, 40_000);

withChrome("the name is known before the browser starts, so that it starts once", async () => {
  const { expectedName, nameWithWindow, startChrome } = await import("./chrome.ts");
  const chrome = await startChrome(path.join(DATA_DIR, "unnamed"), { onPage: async () => {}, onPageGone: () => {}, onEvent: () => {} });
  expect(chrome.userAgent).toContain("Headless");
  expect(await expectedName(findBrowser()!.bin)).toEqual({ major: chrome.version.split(".")[0]!, userAgent: nameWithWindow(chrome.userAgent) });
  chrome.close();
  await chrome.ended;
}, 40_000);

// Chrome opens no window on a Linux without a screen.
test.skipIf(findBrowser() === null || (process.platform === "linux" && !process.env.DISPLAY))("a check that somebody is human is passed in a Chrome window, and stays passed here", async () => {
  // This one takes the window by its toolbar, which a page here has not.
  const asked: { name: string; passed: boolean }[] = [];
  let seen = 0;
  const checked = Bun.serve({
    port: 0,
    fetch: (req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/seen") seen++;
      if (pathname !== "/") return new Response("nothing", { status: 404 });
      const passed = /passed=yes/.test(req.headers.get("cookie") ?? "");
      asked.push({ name: req.headers.get("user-agent") ?? "", passed });
      const [status, body] = passed ? [200, `<title>Welcome</title><p>Welcome<script>setTimeout(() => fetch("/seen"), 1000)</script>`] : [403, `<title>Check</title><p>Are you human?</p><script>if (outerHeight > innerHeight) { document.cookie = "passed=yes; max-age=9999"; location.reload(); }</script>`];
      return new Response(body as string, { status: status as number, headers: { "content-type": "text/html", ...(passed ? {} : { "cf-mitigated": "challenge" }) } });
    },
  });
  const s = await Screen.open();
  try {
    await s.visit(`http://localhost:${checked.port}/`, "Check");
    await s.until("word of the check", () => s.tab?.checksHuman === true);
    s.say({ t: "window", tab: s.shown!, open: true });
    await s.until("the window to have the page", () => s.tab?.problem?.kind === "window");
    // Nothing starts on its folder meanwhile.
    s.say({ t: "history", tab: s.shown!, to: "reload" });
    await s.until("the check to be passed there", () => asked.some((a) => a.passed), 40_000);
    // Nobody closes the window before they saw the page. A Chrome that is ended while it still starts can lose the cookie.
    await s.until("the page in the window", () => seen > 0);
    expect(s.tab?.problem).toEqual({ kind: "window" });
    if (process.platform === "darwin") {
      // One that has its network part in a process of its own can lose the newest cookies as it ends.
      const all = Bun.spawnSync(["ps", "-axww", "-o", "pid=,ppid=,command="]).stdout.toString().split("\n").map((l) => l.trim());
      const { dataDir } = await import("../db-path.ts");
      const window = all.find((l) => l.includes(dataDir) && l.includes("--new-window"));
      expect(window).toBeDefined();
      expect(all.filter((l) => l.split(/\s+/)[1] === window!.split(/\s+/)[0] && l.includes("network.mojom.NetworkService"))).toEqual([]);
    }
    s.say({ t: "window", tab: s.shown!, open: false });
    await s.until("the page here", () => s.tab?.title === "Welcome" && !s.tab.problem && !s.tab.checksHuman, 40_000);
    expect(new Set(asked.map((a) => a.name)).size).toBe(1);
    expect(s.notices).toEqual([]);

    // On a quit it closes too, and nothing starts in its place.
    s.say({ t: "window", tab: s.shown!, open: true });
    await s.until("the window again", () => asked.length >= 5, 40_000);
    await browsers.stopBrowser();
    await browsers.closeWindow("main");
    await Bun.sleep(500);
    expect(s.tab?.problem).toEqual({ kind: "window" });
    s.say({ t: "window", tab: s.shown!, open: false });
    await s.until("the page once more", () => s.tab?.title === "Welcome" && !s.tab.problem, 40_000);
  } finally {
    await browsers.closeWindow("main");
    s.panel.close();
    await checked.stop(true);
  }
}, 180_000);

withChrome("the picture is as sharp and as large as the panel asks", async () => {
  const s = await Screen.open();
  await s.visit(at("/"), "Shop");
  s.show(s.shown, 500, 400, 2);
  const size = (jpeg: Uint8Array) => {
    // The frame header of a JPEG (FFC0 to FFC2) holds height and width.
    for (let i = 2; i < jpeg.length; ) {
      if (jpeg[i + 1]! >= 0xc0 && jpeg[i + 1]! <= 0xc2) return [(jpeg[i + 7]! << 8) | jpeg[i + 8]!, (jpeg[i + 5]! << 8) | jpeg[i + 6]!];
      i += 2 + ((jpeg[i + 2]! << 8) | jpeg[i + 3]!);
    }
    return null;
  };
  await s.until("a sharp picture", () => s.frames.at(-1)?.width === 500 && String(size(s.frames.at(-1)!.image)) === "1000,800");
  s.panel.close();
}, 40_000);

withChrome("typing, other languages, and copying what is selected", async () => {
  const s = await Screen.open();
  await s.visit(at("/cart"), "Cart");
  s.click(60, 35);
  const key = (k: string) => {
    s.say({ t: "key", down: true, key: k, code: `Key${k.toUpperCase()}`, keyCode: k.toUpperCase().charCodeAt(0), text: k, modifiers: 0, location: 0, repeat: false });
    s.say({ t: "key", down: false, key: k, code: `Key${k.toUpperCase()}`, keyCode: k.toUpperCase().charCodeAt(0), text: "", modifiers: 0, location: 0, repeat: false });
  };
  for (const k of "hey") key(k);
  await s.until("the letters", () => s.tab?.title === "typed hey");
  s.say({ t: "compose", text: "に", start: 1, end: 1 });
  s.say({ t: "text", text: "日本 é 😀" });
  await s.until("Japanese", () => s.tab?.title === "typed hey日本 é 😀");
  s.say({ t: "mouse", type: "down", x: 60, y: 35, button: "left", buttons: 1, clicks: 3, modifiers: 0 });
  s.say({ t: "mouse", type: "up", x: 60, y: 35, button: "left", buttons: 0, clicks: 3, modifiers: 0 });
  await s.until("the copied text", () => {
    s.say({ t: "copy", cut: false });
    return s.copied === "hey日本 é 😀";
  });
  s.say({ t: "copy", cut: true });
  await s.until("the field to be empty", () => s.tab?.title === "typed");
  s.panel.close();
}, 40_000);

withChrome("what a page can't show by itself is asked in the panel: a list, a question, a file", async () => {
  const s = await Screen.open();
  await s.visit(at("/cart"), "Cart");
  s.click(40, 110);
  await s.until("the list", () => s.ask?.kind === "choose");
  // It is the page's: without the page there is no list, and with it there is again.
  const { shown } = s;
  s.show(null);
  await s.until("no list", () => s.ask === null);
  s.show(shown);
  await s.until("the list again", () => s.ask?.kind === "choose");
  expect(s.ask).toMatchObject({
    rect: { x: 20, y: 100, width: 100, height: 30 },
    options: [{ label: "S", group: "Small", selected: true, disabled: false }, { label: "M", group: "Small", disabled: true }, { label: "L", group: null, selected: false }],
  });
  s.say({ t: "answer", ask: "an old one", choice: [1] });
  s.say({ t: "answer", ask: s.ask!.id, choice: [2] });
  await s.until("the choice", () => s.tab?.title === "size L" && s.ask === null);

  s.click(40, 310);
  await s.until("the question", () => s.ask?.kind === "dialog");
  expect(s.ask).toMatchObject({ type: "confirm", message: "Sure?" });
  s.say({ t: "answer", ask: s.ask!.id, accept: true });
  await s.until("the answer", () => s.tab?.title === "yes" && s.ask === null);

  const file = path.join(DATA_DIR, "photo.txt");
  await Bun.write(file, "x");
  s.click(40, 210);
  await s.until("the file field", () => s.ask?.kind === "files");
  s.say({ t: "answer", ask: s.ask!.id, paths: [file] });
  await s.until("the file", () => s.tab?.title === "file photo.txt" && s.ask === null);
  s.panel.close();
}, 40_000);

withChrome("the pointer changes with what is under it", async () => {
  const s = await Screen.open();
  await s.visit(at("/"), "Shop");
  const over = (x: number, y: number) => s.say({ t: "mouse", type: "move", x, y, button: "none", buttons: 0, clicks: 0, modifiers: 0 });
  over(500, 500);
  over(40, 110);
  await s.until("a hand", () => s.cursor === "pointer");
  over(500, 500);
  await s.until("an arrow", () => s.cursor === "default");
  s.panel.close();
}, 40_000);

withChrome("a page that opens another one gets a tab beside it, and one that closes takes its tab along", async () => {
  const s = await Screen.open();
  await s.visit(at("/"), "Shop");
  const first = s.shown!;
  s.click(40, 210);
  await s.until("the new tab", () => s.tabs.length === 2 && s.shown !== first && s.tab?.title === "Cart");
  expect(s.tabs.map((t) => t.id)).toEqual([first, s.shown!]);
  s.say({ t: "close", tab: s.shown! });
  await s.until("the first one", () => s.tabs.length === 1 && s.shown === first);
  s.say({ t: "close", tab: first });
  await s.until("no tab", () => s.tabs.length === 0 && s.shown === null);
  s.panel.close();
}, 40_000);

withChrome("a tab is doubled, brought back where it was, and kept while the others close", async () => {
  const s = await Screen.open();
  const urls = () => s.tabs.map((t) => t.url.slice(at("").length)).join(" ");
  await s.visit(at("/"), "Shop");
  const first = s.shown!;
  await s.visit(at("/cart"), "Cart");
  const cart = s.shown!;

  s.say({ t: "duplicate", tab: first });
  await s.until("the same page beside it", () => s.tabs[1]?.id === s.shown && s.tab?.title === "Shop");
  expect(urls()).toBe("/ / /cart");
  s.say({ t: "open", url: at("/who"), after: first });
  await s.until("the new one beside the first", () => s.tabs[1]?.id === s.shown && s.tab?.title === "nobody");
  expect(urls()).toBe("/ /who / /cart");
  expect(s.canReopen).toBe(false);

  s.say({ t: "close", tab: s.shown! });
  await s.until("three tabs", () => s.tabs.length === 3 && s.canReopen);
  s.say({ t: "reopen" });
  await s.until("it is back", () => s.tabs[1]?.id === s.shown && s.tab?.title === "nobody");
  expect(urls()).toBe("/ /who / /cart");
  expect(s.canReopen).toBe(false);

  // The one that stays comes to the screen, and one that nobody named stays too.
  const [, who, second] = s.tabs.map((t) => t.id);
  s.say({ t: "closeOthers", tab: cart, others: [who!, second!, "gone"] });
  await s.until("the one that stays", () => s.tabs.length === 2 && s.shown === cart && s.canReopen);
  expect(s.tabs.map((t) => t.id)).toEqual([first, cart]);
  // The last one closed is the first one back.
  s.say({ t: "reopen" });
  s.say({ t: "reopen" });
  s.say({ t: "reopen" });
  await s.until("both", () => s.tabs.length === 4 && !s.canReopen);
  expect(urls()).toBe("/ /who / /cart");

  // One that isn't on the screen loads again without coming there.
  const { shown } = s;
  s.say({ t: "history", tab: s.tabs[2]!.id, to: "reload" });
  await s.until("its page", () => s.tabs[2]?.title === "Shop" && !s.tabs[2].loading);
  expect(s.shown).toBe(shown);

  // Another panel that shows it gets its new page.
  const other = await Screen.open();
  other.shown = s.tabs[0]!.id;
  other.show(other.shown);
  await other.until("its picture", () => other.frames.length > 0 && !other.tab?.loading);
  await browsers.stopBrowser();
  await other.until("the end of its page", () => other.tab?.problem?.kind === "crashed");
  other.frames.length = 0;
  s.say({ t: "history", tab: other.shown, to: "reload" });
  await other.until("a new picture", () => other.frames.length > 0 && other.tab?.problem === null);
  other.panel.close();
  s.panel.close();
}, 60_000);

withChrome("a reload before the first page has come still brings that page", async () => {
  const held = Promise.withResolvers<void>();
  let asked = 0;
  using server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: async (req) => {
      if (new URL(req.url).pathname !== "/") return new Response(null, { status: 404 });
      if (++asked === 1) await held.promise;
      return new Response("<title>Here</title>", { headers: { "content-type": "text/html" } });
    },
  });
  const s = await Screen.open();
  s.say({ t: "open", url: server.url.href });
  await s.until("the browser to ask", () => asked === 1);
  s.say({ t: "history", tab: s.shown!, to: "reload" });
  await Bun.sleep(200);
  held.resolve();
  await s.until("the page", () => s.tab?.title === "Here" && !s.tab.loading);
  s.panel.close();
}, 40_000);

withChrome("a page only its opener can open is neither doubled nor brought back", async () => {
  const s = await Screen.open();
  await s.visit(at("/popup"), "Popup");
  s.click(40, 30);
  await s.until("the popup", () => s.tabs.length === 2 && s.tab?.url.startsWith("blob:"));
  s.say({ t: "duplicate", tab: s.shown! });
  s.say({ t: "close", tab: s.shown! });
  await s.until("one tab", () => s.tabs.length === 1);
  expect(s.canReopen).toBe(false);
  s.panel.close();
}, 40_000);

withChrome("a tab in incognito is doubled with its sign-in, and never comes back", async () => {
  const s = await Screen.open();
  s.say({ t: "open", url: at("/who#Ann"), profile: INCOGNITO });
  // Before it has a page.
  await s.until("the tab", () => s.tabs.length === 1);
  s.say({ t: "duplicate", tab: s.tabs[0]!.id });
  await s.until("its double", () => s.tabs.length === 2 && s.tabs.every((t) => t.title !== "" && !t.loading), firstStart);
  s.say({ t: "go", tab: s.tabs[1]!.id, url: at("/who") });
  await s.until("the sign-in of the first", () => s.tabs[1]?.title === "Ann");
  s.say({ t: "close", tab: s.tabs[1]!.id });
  await s.until("the first", () => s.tabs.length === 1 && s.shown === s.tabs[0]!.id);
  s.say({ t: "go", tab: s.shown!, url: at("/who") });
  await s.until("the sign-in", () => s.tab?.title === "Ann");
  s.say({ t: "duplicate", tab: s.shown! });
  await s.until("the same user", () => s.tabs.length === 2 && s.tabs[1]!.id === s.shown && s.tab?.title === "Ann");
  expect(s.tab?.profile).toBe(INCOGNITO);
  s.say({ t: "close", tab: s.shown! });
  await s.until("one tab", () => s.tabs.length === 1);
  expect(s.canReopen).toBe(false);
  s.panel.close();
}, 60_000);

withChrome("a page that isn't there says why, and loads once it is", async () => {
  const s = await Screen.open();
  // Not one the system gives out: another test could be given it in between.
  const port = 5519;
  s.say({ t: "open", url: `http://localhost:${port}/` });
  await s.until("the reason", () => s.tab?.problem !== null && s.tab !== undefined && !s.tab.loading);
  expect(s.tab).toMatchObject({ url: `http://localhost:${port}/`, problem: { kind: "load", code: "ERR_CONNECTION_REFUSED" } });
  const up = Bun.serve({ port, fetch: () => new Response("<title>Up</title>", { headers: { "content-type": "text/html" } }) });
  s.say({ t: "history", tab: s.shown!, to: "reload" });
  await s.until("the page", () => s.tab?.title === "Up" && s.tab.problem === null);
  await up.stop(true);
  s.panel.close();
}, 40_000);

withChrome("a download is refused and said, and only web addresses open", async () => {
  const s = await Screen.open();
  await s.visit(at("/"), "Shop");
  s.say({ t: "go", tab: s.shown!, url: "file:///etc/passwd" });
  s.say({ t: "go", tab: s.shown!, url: at("/file.zip") });
  await s.until("the notice", () => s.notices.length > 0);
  expect(s.notices[0]).toBe("file.zip can't be downloaded here.");
  await s.until("the page to rest", () => !s.tab?.loading);
  expect(s.tab?.problem).toBeNull();
  await s.until("the page that is still there", () => s.tab?.url === at("/") && s.tab.title === "Shop");
  s.panel.close();
}, 40_000);

withChrome("tabs come back with their address, and wake when they are looked at", async () => {
  const s = await Screen.open();
  await s.visit(at("/"), "Shop");
  await s.visit(at("/cart"), "Cart");
  s.panel.close();
  await s.until("the tabs to be saved", () => db.browser.tabsOf(OWNER).map((t) => t.title).join() === "Shop,Cart");
  await mod.closeBrowserOf(OWNER, { forget: false });
  const again = await Screen.open();
  await again.until("the tabs", () => again.tabs.length === 2);
  expect(again.tabs.map((t) => [t.url, t.title, t.loading])).toEqual([[at("/"), "Shop", false], [at("/cart"), "Cart", false]]);
  again.shown = again.tabs[1]!.id;
  again.show(again.shown);
  await again.until("a picture", () => again.frames.length > 0 && again.tab?.title === "Cart");
  again.panel.close();
}, 40_000);

test("without a browser the tab says so, and works when there is one", async () => {
  await browsers.stopBrowser();
  const was = process.env.AGETOR_BROWSER_BIN;
  process.env.AGETOR_BROWSER_BIN = path.join(DATA_DIR, "nowhere");
  const s = await Screen.open();
  s.show(null);
  s.say({ t: "open", url: at("/") });
  await s.until("the reason", () => s.tab?.problem?.kind === "no-browser");
  if (was === undefined) delete process.env.AGETOR_BROWSER_BIN;
  else process.env.AGETOR_BROWSER_BIN = was;
  if (findBrowser() !== null) {
    s.say({ t: "history", tab: s.shown!, to: "reload" });
    await s.until("the page", () => s.tab?.title === "Shop");
  }
  s.panel.close();
}, 40_000);

test.skipIf(findBrowser() === null || process.platform === "win32")("a page asked for while its Chrome ends gets the next one", async () => {
  await browsers.stopBrowser();
  const was = process.env.AGETOR_BROWSER_BIN;
  // Its program stays for a while after it closed its pipes, as Chrome's does on a busy Windows.
  const slow = path.join(DATA_DIR, "slow-chrome");
  writeFileSync(slow, `#!/bin/sh\n"${findBrowser()!.bin}" "$@" &\nexec 3>&- 4>&-\nwait\nsleep 4\n`, { mode: 0o755 });
  process.env.AGETOR_BROWSER_BIN = slow;
  const s = await Screen.open();
  try {
    s.show(null);
    s.say({ t: "open", url: at("/") });
    await s.until("the page", () => s.tab?.title === "Shop");
    await browsers.stopBrowser();
    s.say({ t: "open", url: at("/cart") });
    await s.until("the next page", () => s.tab?.title === "Cart");
    // The tab that was open is still there.
    expect(s.tabs.map((t) => t.title)).toEqual(["Shop", "Cart"]);
  } finally {
    if (was === undefined) delete process.env.AGETOR_BROWSER_BIN;
    else process.env.AGETOR_BROWSER_BIN = was;
    s.panel.close();
  }
}, 40_000);

withChrome("each profile has its own accounts, and incognito tabs share none and keep none", async () => {
  const s = await Screen.open();
  expect(s.standard).toBe("main");
  const added = await browser.addProfile({ name: "Store owner", color: "orange" });
  if (!added.ok) throw new Error(added.error);
  await s.until("the new profile", () => s.profiles.length === 2);
  const shopper = "main";
  const owner = added.profile.id;
  const open = async (profile: string, who: string, title = "nobody") => {
    s.say({ t: "open", url: at(`/who${who && `#${who}`}`), profile });
    await s.until(`${title} in ${profile}`, () => s.tab?.profile === profile && s.tab.title === title && !s.tab.loading, 60_000); // Each profile starts a Chrome.
    return s.shown!;
  };
  await open(shopper, "ann");
  await open(owner, "bob");
  await open(shopper, "", "ann");
  const third = await open(owner, "", "bob");
  await open(INCOGNITO, "eve");
  // What it opened belongs to it. Another incognito tab doesn't.
  s.click(40, 210);
  await s.until("what an incognito tab opened", () => s.tab?.profile === INCOGNITO && s.tab.title === "eve");
  await open(INCOGNITO, "");

  // The same address with another account.
  s.say({ t: "profile", tab: third, profile: shopper });
  s.show((s.shown = third));
  await s.until("the page as the shopper", () => s.tab?.id === third && s.tab.title === "ann" && s.tab.url === at("/who"));

  // Nothing of incognito is on the disk.
  await Bun.sleep(700);
  expect(db.db.query<{ p: string }, []>("SELECT DISTINCT profile_id AS p FROM browser_tabs ORDER BY 1").all().map((r) => r.p).sort()).toEqual([owner, shopper].sort());

  await mod.signOutProfile(shopper);
  await s.until("the shopper signed out", () => s.tab?.title === "nobody" && !s.tab.loading);

  expect(await browser.removeProfile(owner)).toEqual([]);
  await s.until("one profile", () => s.profiles.length === 1);
  expect(s.tabs.filter((t) => t.profile === owner)).toEqual([]);
  expect(await browser.removeProfile("main")).toBeNull();
  s.panel.close();
}, 150_000);

test("the default of a project is what its tasks start with, and Main when that profile goes", async () => {
  const added = await browser.addProfile({ name: "Tester", color: "green" });
  if (!added.ok) throw new Error(added.error);
  expect(await browser.addProfile({ name: "tester", color: "red" })).toMatchObject({ ok: false, code: "name-taken" });
  const { op, browser: saved } = await import("../db-async.ts");
  const made = await op("crew.create", [{ name: "Browser test", browserProfile: added.profile.id }]);
  if (!made.ok) throw new Error(made.error);
  const owner: BrowserOwner = { kind: "crew", id: made.crew.id };
  expect((await saved.standardOf(owner)).profile).toBe(added.profile.id);
  expect(await op("crew.update", [made.crew.id, { browserProfile: "nobody" }])).toMatchObject({ ok: false, code: "unknown-item" });
  expect(await browser.updateProfile(added.profile.id, { name: "QA" })).toMatchObject({ ok: true, profile: { name: "QA", color: "green" } });
  expect(await browser.removeProfile(added.profile.id)).toEqual([made.crew.id]);
  expect((await saved.standardOf(owner)).profile).toBe("main");
  await op("crew.delete", [made.crew.id]);
});

withChrome("something on a page is found, described and pictured", async () => {
  const s = await Screen.open();
  s.show(null);
  await s.visit(at("/pay"), "Pay now");
  const point = async (x: number, y: number, what: string) => {
    s.say({ t: "point", x, y });
    await s.until(what, () => s.pointed?.what === what);
    return s.pointed!.rect;
  };
  const pick = async (on: BrowserPicked["rect"] | { x: number; y: number } | null = null) => {
    s.picked = undefined;
    s.say({ t: "pick", on });
    await s.until("the answer", () => s.picked !== undefined);
    return s.picked!;
  };

  expect(await point(60, 40, 'button "Pay $54.00"')).toEqual({ x: 20, y: 20, width: 120, height: 40 });
  const pay = await pick({ x: 61, y: 41 });
  expect(pay.spot).toMatchObject({ url: at("/pay"), title: "Pay now", width: 800, height: 600, what: 'button "Pay $54.00"' });
  expect(pay.spot.lines).toContain("In: body > div#card > button.pay.big:nth-of-type(1)");
  expect(pay.spot.lines).toContain("Component: Checkout (app/src/Checkout.tsx:7), in Shop");
  expect(pay.spot.lines.at(-1)).toStartWith("Styles: color: ");
  // The part of the page that is on the screen, although it is scrolled.
  const { png, shows } = pay.picture!;
  expect(shows).toEqual({ x: 0, y: 0, width: 320, height: 200 });
  const bytes = Buffer.from(png, "base64");
  expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([320, 200]);

  s.say({ t: "step", to: "next" });
  await s.until("the one beside it", () => s.pointed?.what === 'button "Later"');
  s.say({ t: "step", to: "out" });
  await s.until("what is around it", () => s.pointed?.what === "div#card");
  s.say({ t: "step", to: "in" });
  await s.until("back in", () => s.pointed?.what === 'button "Later"');

  // What the user typed is neither told nor shown.
  s.click(60, 80);
  await point(60, 80, 'field "Card number"');
  const field = await pick();
  expect(JSON.stringify(field.spot)).not.toContain("4111");
  s.say({ t: "text", text: "WWWW" });
  await Bun.sleep(200);
  expect((await pick()).picture).toEqual(field.picture);

  expect(await point(30, 210, 'button "Inside"')).toMatchObject({ x: 20, y: 200 });
  expect(await point(40, 315, 'link "Terms"')).toMatchObject({ x: 25, y: 305, height: 30 });
  const area = await pick({ x: 10, y: 10, width: 400, height: 120 });
  expect(area.rect).toEqual({ x: 10, y: 10, width: 400, height: 120 });
  expect(area.spot.lines[1]).toBe('Shows: button "Pay $54.00", button "Later", field "Card number"');
  s.panel.close();
}, 30_000);

withChrome("a Chrome that ended closes nothing that was opened since", async () => {
  const { startChrome } = await import("./chrome.ts");
  // In a function of its own, so that nothing here holds on to it.
  const use = async (dir: string) => {
    const chrome = await startChrome(path.join(DATA_DIR, dir), { onPage: async () => {}, onPageGone: () => {}, onEvent: () => {} });
    chrome.close();
    await chrome.ended;
  };
  await use("short-1");
  await Bun.sleep(50);
  const opened = Array.from({ length: 12 }, () => openSync(import.meta.path, "r"));
  for (let i = 0; i < 10; i++) {
    Bun.gc(true);
    await Bun.sleep(10);
  }
  for (const fd of opened) expect(fstatSync(fd).isFile()).toBe(true);
  for (const fd of opened) closeSync(fd);
}, 40_000);
