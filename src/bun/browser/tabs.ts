// The tabs of Agetor's own browser: whose they are, which one is on the
// screen, and the Chrome they run in (docs/architecture/browser.md#tabs).

import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  BROWSER_LIMITS, browserOwnerKey, type BrowserClientMessage, type BrowserOwner, type BrowserProblem, type BrowserServerMessage, type BrowserTab, browserUrl, packBrowserFrame,
} from "../../shared/browser.ts";
import { browser as saved, op } from "../db-async.ts";
import { dataDir } from "../db-path.ts";
import type { CdpEvent } from "./cdp.ts";
import { BrowserStartError, type Chrome, type ChromePage, startChrome } from "./chrome.ts";
import { LivePage, type PageHooks, type PageView, setUpPage } from "./page.ts";

interface Tab {
  id: string;
  owner: Owner;
  url: string;
  title: string;
  /** Null while it is asleep: it then has an address and no page. */
  page: LivePage | null;
  /** Its page while that is being made, so that it is made once. */
  waking: Promise<LivePage> | null;
  /** Why it could not get a page. */
  problem: BrowserProblem | null;
  /** Its newest picture while it is filmed, for a panel that comes to it later. */
  picture: Uint8Array<ArrayBuffer> | null;
  usedAt: number;
}

interface Owner {
  owner: BrowserOwner;
  tabs: Tab[];
  panels: Set<Panel>;
  saving: ReturnType<typeof setTimeout> | null;
}

/** How a panel is spoken to. */
export interface PanelLine {
  send(message: BrowserServerMessage): void;
  sendFrame(bytes: Uint8Array<ArrayBuffer>): void;
}

const owners = new Map<string, Promise<Owner>>();
/** Every page there is, by Chrome's id for it. */
const byTarget = new Map<string, Tab>();
let running: Promise<Chrome> | null = null;

/** A tab nobody looked at or used for this long gives its page back and keeps its address. */
const ASLEEP_AFTER_MS = 60 * 60_000;
const SAVE_MS = 500;
/** Chrome lets go of its folder a moment after it was asked to end. */
const START_TRIES = 4;

// ── the browser ─────────────────────────────────────────────────────────────

async function start(): Promise<Chrome> {
  const dir = path.join(dataDir, "browser", "profiles", "main");
  for (let n = 1; ; n++) {
    try {
      const chrome = await startChrome(dir, { onPage, onPageGone, onEvent });
      const tidy = setInterval(() => letSleep(chrome), 60_000);
      tidy.unref();
      void chrome.ended.then(() => {
        clearInterval(tidy);
        running = null;
        for (const tab of [...byTarget.values()]) losePage(tab);
      });
      return chrome;
    } catch (e) {
      if (n === START_TRIES || !(e instanceof BrowserStartError) || !e.busy) throw e;
      await Bun.sleep(400 * n);
    }
  }
}

function browser(): Promise<Chrome> {
  running ??= start().catch((e: Error) => {
    running = null;
    throw e;
  });
  return running;
}

async function onPage(chrome: Pick<Chrome, "send" | "version">, made: ChromePage): Promise<void> {
  const setUp = setUpPage(chrome, made);
  if (made.ours) return setUp;
  // A page opened this one: it becomes the tab next to it.
  const opener = made.openerId === null ? undefined : byTarget.get(made.openerId);
  if (!opener || opener.owner.tabs.length >= BROWSER_LIMITS.tabs) return void chrome.send("Target.closeTarget", { targetId: made.targetId }).catch(() => {});
  const tab = addTab(opener.owner, "", opener);
  givePage(tab, new LivePage(chrome, made, hooksOf(tab)));
  void setUp.then(() => tab.page?.begin()).catch(() => {});
  for (const p of opener.owner.panels) if (p.shown === opener) p.bring(tab);
}

function onPageGone(targetId: string): void {
  const tab = byTarget.get(targetId);
  if (!tab) return;
  // It closed itself, and its tab goes with it.
  byTarget.delete(targetId);
  tab.page = null;
  removeTab(tab);
}

function onEvent(e: CdpEvent): void {
  if (e.method === "Browser.downloadWillBegin") {
    const { frameId, url, suggestedFilename } = e.params as { frameId: string; url: string; suggestedFilename: string };
    // A page and its main frame have the same id.
    const tab = byTarget.get(frameId);
    if (tab) tell(tab, { t: "notice", text: `${suggestedFilename || "This file"} can't be downloaded here.`, url: browserUrl(url) });
    return;
  }
  for (const tab of byTarget.values()) if (tab.page?.owns(e)) return tab.page.handle(e);
}

function letSleep(chrome: Chrome): void {
  const before = Date.now() - ASLEEP_AFTER_MS;
  for (const tab of byTarget.values()) if (tab.usedAt < before && !onScreen(tab)) putToSleep(tab);
  if (byTarget.size === 0 && !opening) chrome.close();
}

// ── a tab's page ────────────────────────────────────────────────────────────

/** Tabs that are getting a page: Chrome isn't closed under them. */
let opening = 0;

function givePage(tab: Tab, page: LivePage): void {
  tab.page = page;
  tab.problem = null;
  byTarget.set(page.targetId, tab);
}

function losePage(tab: Tab, problem: BrowserProblem | null = null): void {
  if (tab.page) byTarget.delete(tab.page.targetId);
  tab.page = null;
  tab.picture = null;
  tab.problem = problem;
  changed(tab.owner);
}

function putToSleep(tab: Tab): void {
  const { page } = tab;
  if (!page) return;
  losePage(tab);
  void page.close();
}

/** Its page, made now when it has none, at its last address. */
function wake(tab: Tab): Promise<LivePage> {
  tab.usedAt = Date.now();
  if (tab.page) return Promise.resolve(tab.page);
  tab.waking ??= makePage(tab).finally(() => {
    tab.waking = null;
  });
  return tab.waking;
}

async function makePage(tab: Tab): Promise<LivePage> {
  opening++;
  try {
    const chrome = await browser();
    const page = new LivePage(chrome, await chrome.open(), hooksOf(tab));
    if (!tab.owner.tabs.includes(tab)) {
      void page.close();
      throw new Error("the tab was closed");
    }
    givePage(tab, page);
    if (tab.url) void page.go(tab.url).catch(() => {});
    else await page.begin();
    return page;
  } catch (e) {
    if (!tab.page) losePage(tab, { kind: "no-browser", text: (e as Error).message });
    throw e;
  } finally {
    opening--;
  }
}

const hooksOf = (tab: Tab): PageHooks => ({
  onState: () => {
    const state = tab.page?.state;
    if (!state) return;
    if (state.url !== tab.url || state.title !== tab.title) {
      tab.url = state.url;
      tab.title = state.title;
      save(tab.owner);
    }
    changed(tab.owner);
  },
  onFrame: (image, width, height) => {
    const bytes = (tab.picture = packBrowserFrame({ tab: tab.id, width, height, image }));
    for (const p of tab.owner.panels) if (p.shown === tab) p.picture(bytes);
  },
  onCursor: (cursor) => tell(tab, { t: "cursor", cursor }),
  onAsk: () => tell(tab, { t: "ask", ask: tab.page?.ask ?? null }),
});

// ── tabs ────────────────────────────────────────────────────────────────────

function ownerOf(owner: BrowserOwner): Promise<Owner> {
  const key = browserOwnerKey(owner);
  let got = owners.get(key);
  if (!got) {
    got = saved.tabsOf(owner).then((tabs) => {
      const o: Owner = { owner, tabs: [], panels: new Set(), saving: null };
      o.tabs = tabs.map((t) => ({ ...t, owner: o, page: null, waking: null, problem: null, picture: null, usedAt: 0 }));
      return o;
    });
    owners.set(key, got);
    got.catch(() => owners.delete(key));
  }
  return got;
}

function addTab(owner: Owner, url: string, after?: Tab): Tab {
  const tab: Tab = { id: randomUUID(), owner, url, title: "", page: null, waking: null, problem: null, picture: null, usedAt: Date.now() };
  owner.tabs.splice(after ? owner.tabs.indexOf(after) + 1 : owner.tabs.length, 0, tab);
  save(owner);
  changed(owner);
  return tab;
}

function removeTab(tab: Tab): void {
  const { owner } = tab;
  const at = owner.tabs.indexOf(tab);
  if (at < 0) return;
  owner.tabs.splice(at, 1);
  putToSleep(tab);
  save(owner);
  for (const p of owner.panels) if (p.shown === tab) p.bring(owner.tabs[at] ?? owner.tabs[at - 1] ?? null);
  changed(owner);
}

function save(owner: Owner): void {
  owner.saving ??= setTimeout(() => {
    owner.saving = null;
    const tabs = owner.tabs.map(({ id, url, title }) => ({ id, url, title }));
    op("browser.saveTabs", [owner.owner, tabs]).catch((e: Error) => console.warn(`[agetor:browser] tabs were not saved: ${e.message}`));
  }, SAVE_MS);
}

const shape = ({ id, url, title, page, waking, problem }: Tab): BrowserTab => ({
  id, url, title,
  loading: page ? page.state.loading : waking !== null,
  canGoBack: page?.state.canGoBack ?? false,
  canGoForward: page?.state.canGoForward ?? false,
  problem: page ? page.state.problem : problem,
});

/** Tell the owner's panels how its tabs are, once for everything that changes together. */
function changed(owner: Owner): void {
  for (const p of owner.panels) p.refresh();
}

const onScreen = (tab: Tab): boolean => [...tab.owner.panels].some((p) => p.shown === tab);

function tell(tab: Tab, message: BrowserServerMessage): void {
  for (const p of tab.owner.panels) if (p.shown === tab) p.line.send(message);
}

// ── a panel ─────────────────────────────────────────────────────────────────

/** The browser on somebody's screen, over the tabs of one owner. */
export class Panel {
  shown: Tab | null = null;
  readonly line: PanelLine;
  readonly #owner: Owner;
  #view: PageView | null = null;
  /** A picture is on its way or being drawn. */
  #drawing = false;
  #next: Uint8Array<ArrayBuffer> | null = null;
  #telling = false;

  constructor(owner: Owner, line: PanelLine) {
    this.#owner = owner;
    this.line = line;
    owner.panels.add(this);
    this.refresh();
  }

  refresh(): void {
    if (this.#telling) return;
    this.#telling = true;
    queueMicrotask(() => {
      this.#telling = false;
      if (this.#owner.panels.has(this)) this.line.send({ t: "tabs", tabs: this.#owner.tabs.map(shape) });
    });
  }

  /** One picture is drawn at a time, and only the newest of those that came meanwhile follows. */
  picture(bytes: Uint8Array<ArrayBuffer>): void {
    if (this.#drawing) {
      this.#next = bytes;
      return;
    }
    this.#drawing = true;
    this.line.sendFrame(bytes);
  }

  /** Bring a tab to the screen from here. The panel answers with its size. */
  bring(tab: Tab | null): void {
    this.#put(tab);
    this.refresh();
    queueMicrotask(() => this.line.send({ t: "shown", tab: tab?.id ?? null }));
  }

  #put(tab: Tab | null): void {
    const before = this.shown;
    this.shown = tab;
    this.#next = null;
    if (before && before !== tab) {
      before.usedAt = Date.now();
      if (!onScreen(before)) {
        before.picture = null;
        void before.page?.show(null).catch(() => {});
      }
    }
    if (!tab) return;
    this.line.send({ t: "ask", ask: tab.page?.ask ?? null });
    if (tab.picture) this.picture(tab.picture);
    const view = this.#view;
    if (view) wake(tab).then((page) => (this.shown === tab ? page.show(view) : undefined)).catch(() => {});
    this.refresh();
  }

  receive(m: BrowserClientMessage): void {
    const find = (id: string) => this.#owner.tabs.find((t) => t.id === id);
    const done = (work: Promise<unknown> | undefined) => void work?.catch(() => {});
    const page = this.shown?.page;
    switch (m.t) {
      case "show": {
        this.#view = { width: m.width, height: m.height, scale: m.scale };
        this.#drawing = false;
        return this.#put(m.tab === null ? null : find(m.tab) ?? null);
      }
      case "drawn": {
        const next = this.#next;
        this.#next = null;
        this.#drawing = next !== null;
        if (next) this.line.sendFrame(next);
        return;
      }
      case "open": {
        const url = m.url && browserUrl(m.url);
        if (url === null) return;
        if (this.#owner.tabs.length >= BROWSER_LIMITS.tabs) return this.line.send({ t: "notice", text: `There can be ${BROWSER_LIMITS.tabs} tabs here. Close one first.`, url: null });
        return this.bring(addTab(this.#owner, url));
      }
      case "close": {
        const tab = find(m.tab);
        return tab && removeTab(tab);
      }
      case "go": {
        const tab = find(m.tab);
        const url = browserUrl(m.url);
        return tab && url ? goTo(tab, url) : undefined;
      }
      case "history": {
        const tab = find(m.tab);
        // One without a page has nothing but its address to load.
        return done(tab && (tab.page ? tab.page.move(m.to) : m.to === "reload" ? this.#again(tab) : undefined));
      }
      case "trust":
        return done(find(m.tab)?.page?.trustCertificate());
      case "copy":
        return done(page?.selectedText(m.cut).then((text) => text && this.line.send({ t: "copied", text })));
      case "answer":
        return done(page?.answer(m));
      default:
        if (this.shown) this.shown.usedAt = Date.now();
        return done(page?.input(m));
    }
  }

  async #again(tab: Tab): Promise<void> {
    tab.problem = null;
    this.#put(tab);
  }

  close(): void {
    this.#owner.panels.delete(this);
    this.#put(null);
  }
}

function goTo(tab: Tab, url: string): void {
  tab.url = url;
  if (tab.page) void tab.page.go(url).catch(() => {});
  else void wake(tab).catch(() => {});
}

// ── from outside ────────────────────────────────────────────────────────────

export const openPanel = async (owner: BrowserOwner, line: PanelLine): Promise<Panel> => new Panel(await ownerOf(owner), line);

/** Its worktree goes, and so do the pages. `forget`: the task or project itself is gone. */
export async function closeBrowserOf(owner: BrowserOwner, { forget }: { forget: boolean }): Promise<void> {
  const key = browserOwnerKey(owner);
  const o = await owners.get(key)?.catch(() => null);
  if (!o) return;
  for (const tab of o.tabs) putToSleep(tab);
  if (!forget) return;
  owners.delete(key);
  if (o.saving) clearTimeout(o.saving);
  o.tabs = [];
}

/** Chrome ends with this process anyway. Asked first, it also writes down what its pages kept. */
export async function stopBrowser(): Promise<void> {
  const chrome = await running?.catch(() => null);
  if (!chrome) return;
  chrome.close();
  await Promise.race([chrome.ended, Bun.sleep(2000)]);
}
