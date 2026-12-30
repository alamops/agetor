// The tabs of Agetor's own browser: whose they are, which one is on the
// screen, and the Chrome they run in (docs/architecture/browser.md#tabs).

import { randomUUID } from "node:crypto";
import {
  BROWSER_LIMITS, browserOwnerKey, type BrowserClientMessage, type BrowserOwner, type BrowserPin, type BrowserProblem, type BrowserProfile, type BrowserServerMessage, type BrowserTab, browserUrl, DEVICE_PROFILE, INCOGNITO, MAIN_PROFILE, packBrowserFrame, TEST_PROFILE,
} from "../../shared/browser.ts";
import { type ChosenDevice, chosenDevice, DEVICE_LIMIT_PREF, type DeviceSettings, type DeviceTool, parseDeviceId, parseDeviceLimit, parseDeviceSettings, titleOfDevice } from "../../shared/device.ts";
import { browser as saved, op, preferences } from "../db-async.ts";
import type { BrowserStandard } from "../db-core/browser.ts";
import { closeScreen, devicesInUse, findDevice, findDevices, openScreen, runningOf, settingsOf } from "../devices/devices.ts";
import { PartPointer } from "../devices/parts.ts";
import type { RunningDevice } from "../devices/running.ts";
import type { DeviceScreen } from "../devices/screen.ts";
import { downloadTool, toolDownload, ToolMissing } from "../devices/tools.ts";
import type { CdpEvent } from "./cdp.ts";
import { chromeOf, type ChromeHooks, closeUnused, closeWindow, emptyProfile, isInWindow, openWindow, ProfileInWindow } from "./browsers.ts";
import type { Chrome, ChromePage, PageSender } from "./chrome.ts";
import { downloadBrowser, downloadState } from "./download.ts";
import { needsDownload } from "./find.ts";
import { Recorder } from "./recorder.ts";
import { LivePage, type PageHooks, type PageView, setUpPage, setUpWatched, START_VIEW } from "./page.ts";
import { commentsOnPage, type ShownComment, shownComments } from "./pins.ts";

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
  profile: string;
  /** Only while it is incognito and had a page. */
  context: Context | null;
  /** An agent opened it. */
  agents: boolean;
  /** Who did something in it last. Its page says so (`isDriven`). */
  hand: "user" | "agent";
  /** What agents do in it right now. */
  driving: number;
  /** Of the page a test had last. */
  testSize: { width: number; height: number } | null;
  /** A phone or tablet, which it then has in place of a page. */
  device: TabDevice | null;
}

interface TabDevice extends ChosenDevice {
  /** What the user points at on it. */
  pointer: PartPointer | null;
  /** Null while nobody uses it. */
  screen: DeviceScreen | null;
  opening: Promise<DeviceScreen> | null;
  /** An agent makes a video of it. */
  filmed: boolean;
}

/** Where an incognito tab, and what it opened, keeps its sign-ins. It is gone with the last of them. */
interface Context {
  id: string;
  chrome: Chrome;
  tabs: Set<Tab>;
}

interface Owner {
  owner: BrowserOwner;
  tabs: Tab[];
  panels: Set<Panel>;
  saving: ReturnType<typeof setTimeout> | null;
  /** The tabs the user closed, the last one at the end. */
  closed: ClosedTab[];
  /** What agents pinned on its pages, while a panel is open. */
  comments: ShownComment[];
}

interface ClosedTab {
  url: string;
  profile: string;
  /** Its place among the others. */
  at: number;
}

/** How a panel is spoken to. */
export interface PanelLine {
  send(message: BrowserServerMessage): void;
  sendFrame(bytes: Uint8Array<ArrayBuffer>): void;
}

const owners = new Map<string, Promise<Owner>>();
/** Those of them that are read from the disk. */
const loaded = new Set<Owner>();
/** Every page there is, by Chrome's id for it. */
const byTarget = new Map<string, Tab>();

/** A tab nobody looked at or used for this long gives its page back and keeps its address. */
const ASLEEP_AFTER_MS = 60 * 60_000;
const SAVE_MS = 500;
const PINS_MS = 120;

// ── the browser ─────────────────────────────────────────────────────────────

const allTabs = (): Tab[] => [...loaded].flatMap((o) => o.tabs);

const hooks: ChromeHooks = {
  onPage,
  onPageGone,
  onEvent,
  onEnd: (profile) => {
    for (const tab of allTabs().filter((t) => t.profile === profile)) {
      if (tab.page) losePage(tab, isInWindow(profile) ? { kind: "window" } : onScreen(tab) ? { kind: "crashed" } : null);
      tab.context = null;
    }
  },
};

/** Close the pages nobody used for long, and a Chrome that has none left. */
const tidy = setInterval(() => {
  const before = Date.now() - ASLEEP_AFTER_MS;
  // A fresh device would lose what is on it.
  for (const tab of allTabs()) if ((tab.page || (tab.device?.screen && !tab.device.fresh)) && tab.usedAt < before && !onScreen(tab)) putToSleep(tab);
  if (opening > 0) return;
  const used = new Set(allTabs().filter((t) => t.page || t.context).map((t) => t.profile));
  // It makes the pictures for them.
  if ([...loaded].some((o) => [...o.panels].some((p) => p.phone))) used.add(INCOGNITO);
  closeUnused(used);
}, 60_000);
tidy.unref();

/** Where the pictures for a phone are made small, in a page that has nobody's accounts. */
export const chromeForPhones = (): Promise<Chrome> => chromeOf(INCOGNITO, hooks);

async function onPage(profile: string, chrome: PageSender, made: ChromePage): Promise<void> {
  const setUp = setUpPage(chrome, made);
  if (made.ours) return setUp;
  // A page opened this one: it becomes the tab next to it.
  const opener = made.openerId === null ? undefined : byTarget.get(made.openerId);
  if (!opener || opener.owner.tabs.length >= BROWSER_LIMITS.tabs) return void chrome.send("Target.closeTarget", { targetId: made.targetId }).catch(() => {});
  const tab = addTab(opener.owner, "", profile, besideOf(opener));
  tab.agents = opener.agents;
  tab.hand = isDriven(opener) ? "agent" : "user";
  joinContext(tab, opener.context);
  const page = new LivePage(chrome, made, hooksOf(tab));
  if (tab.hand === "agent") void page.setDriven(true);
  givePage(tab, page);
  void setUp.then(() => tab.page?.begin()).catch(() => {});
  for (const p of opener.owner.panels) if (p.shown === opener && p.mayTurn) p.bring(tab);
}

function onPageGone(targetId: string): void {
  const tab = byTarget.get(targetId);
  if (!tab) return;
  // It closed itself, and its tab goes with it.
  byTarget.delete(targetId);
  tab.page?.recorder?.onOver?.();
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
  tab.page?.recorder?.onOver?.();
  tab.page = null;
  tab.picture = null;
  tab.problem = problem;
  // An agent that comes back to it says so.
  tab.hand = "user";
  changed(tab.owner);
}

function putToSleep(tab: Tab): void {
  if (tab.device?.screen) loseScreen(tab);
  // One that still starts finds that nobody wants it any more.
  else if (tab.device?.opening) tab.device = inTab(tab.device);
  const { page } = tab;
  if (!page) return;
  losePage(tab);
  // A test goes on without anybody watching.
  void (tab.profile === TEST_PROFILE ? page.show(null) : page.close())?.catch(() => {});
}

/** Its page, made now when it has none, at its last address. */
function wake(tab: Tab): Promise<LivePage> {
  tab.usedAt = Date.now();
  if (tab.page) return Promise.resolve(tab.page);
  if (tab.profile === TEST_PROFILE) return Promise.reject(new Error("the test has no page open"));
  tab.waking ??= makePage(tab).finally(() => {
    tab.waking = null;
  });
  return tab.waking;
}

// ── a tab's device ──────────────────────────────────────────────────────────

function loseScreen(tab: Tab, problem: BrowserProblem | null = null): void {
  const { device } = tab;
  if (device?.screen) closeScreen(device.screen);
  if (device) device.screen = device.pointer = null;
  tab.picture = null;
  tab.problem = problem;
  changed(tab.owner);
}

/** Its screen, with the device started when it doesn't run. */
function wakeDevice(tab: Tab, device: TabDevice): Promise<DeviceScreen> {
  tab.usedAt = Date.now();
  if (device.screen) return Promise.resolve(device.screen);
  tab.problem = null;
  device.opening ??= openScreen({ device, user: tab.id }, {
    onFrame: (image, width, height, turn) => {
      if (tab.device !== device) return;
      const bytes = (tab.picture = packBrowserFrame({ tab: tab.id, width, height, turn, image }));
      for (const p of tab.owner.panels) if (p.shown === tab) p.picture(bytes);
    },
    onState: () => changed(tab.owner),
    onGone: () => tab.device === device && loseScreen(tab, { kind: "device", text: "It was closed, or it crashed." }),
  }).then((screen) => {
    if (tab.device !== device || !tab.owner.tabs.includes(tab)) {
      closeScreen(screen);
      throw new Error("the tab was closed, or has another device");
    }
    device.pointer = new PartPointer(screen, `${titleOfDevice(device)}, ${device.os}`);
    if (screen.lacks) tell(tab, { t: "notice", text: screen.lacks, url: null });
    return (device.screen = screen);
  }).catch((e: Error) => {
    if (tab.device === device) loseScreen(tab, e instanceof ToolMissing ? { kind: "tool", tool: e.tool } : { kind: "device", text: e.message });
    throw e;
  }).finally(() => {
    device.opening = null;
    changed(tab.owner);
  });
  changed(tab.owner);
  return device.opening;
}

const inTab = (device: ChosenDevice): TabDevice => ({ ...chosenDevice(device), screen: null, pointer: null, opening: null, filmed: false });

function setDevice(tab: Tab, found: ChosenDevice): void {
  if (tab.device?.id === found.id && tab.device.fresh === found.fresh && !tab.problem) return;
  putToSleep(tab);
  tab.device = inTab(found);
  tab.title = titleOfDevice(found);
  tab.problem = null;
  save(tab.owner);
  changed(tab.owner);
  for (const p of tab.owner.panels) if (p.shown === tab) p.again();
}

function joinContext(tab: Tab, context: Context | null): void {
  tab.context = context;
  context?.tabs.add(tab);
}

function leaveContext(tab: Tab): void {
  const { context } = tab;
  tab.context = null;
  if (context?.tabs.delete(tab) && context.tabs.size === 0) context.chrome.dropContext(context.id);
}

async function makePage(tab: Tab): Promise<LivePage> {
  const { profile } = tab;
  opening++;
  try {
    const chrome = await chromeOf(profile, hooks);
    if (profile === INCOGNITO && !tab.context) joinContext(tab, { id: await chrome.makeContext(), chrome, tabs: new Set() });
    const page = new LivePage(chrome, await chrome.open(tab.context?.id), hooksOf(tab));
    if (!tab.owner.tabs.includes(tab) || tab.profile !== profile) {
      void page.close();
      leaveContext(tab);
      throw new Error("the tab was closed, or changed its profile");
    }
    if (isDriven(tab)) void page.setDriven(true);
    givePage(tab, page);
    if (tab.url) void page.go(tab.url).catch(() => {});
    else await page.begin();
    return page;
  } catch (e) {
    if (!tab.page) losePage(tab, e instanceof ProfileInWindow || isInWindow(profile) ? { kind: "window" } : { kind: "no-browser", text: (e as Error).message });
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
      for (const p of tab.owner.panels) if (p.shown === tab) p.pins();
    }
    changed(tab.owner);
  },
  onFrame: (image, width, height) => {
    if (tab.profile === TEST_PROFILE && (tab.testSize?.width !== width || tab.testSize.height !== height)) {
      tab.testSize = { width, height };
      changed(tab.owner);
    }
    const bytes = (tab.picture = packBrowserFrame({ tab: tab.id, width, height, turn: 0, image }));
    for (const p of tab.owner.panels) if (p.shown === tab) {
      p.picture(bytes);
      p.pins();
    }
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
      const o: Owner = { owner, tabs: [], panels: new Set(), saving: null, closed: [], comments: [] };
      o.tabs = tabs.map((t) => ({ ...t, owner: o, page: null, waking: null, problem: null, picture: null, usedAt: 0, context: null, agents: false, hand: "user", driving: 0, testSize: null, device: t.device && inTab(t.device) }));
      loaded.add(o);
      return o;
    });
    owners.set(key, got);
    got.catch(() => owners.delete(key));
  }
  return got;
}

const besideOf = (tab: Tab): number => tab.owner.tabs.indexOf(tab) + 1;

function addTab(owner: Owner, url: string, profile: string, at = owner.tabs.length): Tab {
  const tab: Tab = { id: randomUUID(), owner, url, title: "", page: null, waking: null, problem: null, picture: null, usedAt: Date.now(), profile, context: null, agents: false, hand: "user", driving: 0, testSize: null, device: null };
  owner.tabs.splice(at, 0, tab);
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
  leaveContext(tab);
  save(owner);
  for (const p of owner.panels) if (p.shown === tab) p.bring((p.mayTurn ? owner.tabs[at] ?? owner.tabs[at - 1] : null) ?? null);
  changed(owner);
}

/** As {@link removeTab}, for one the user may want back. */
function closeTab(tab: Tab): void {
  const { owner, url, profile, device } = tab;
  // Incognito forgets everything when its tab closes, and a test is over by itself.
  if (browserUrl(url) && !device && profile !== INCOGNITO && profile !== TEST_PROFILE) {
    owner.closed.push({ url, profile, at: owner.tabs.indexOf(tab) });
    if (owner.closed.length > BROWSER_LIMITS.tabs) owner.closed.shift();
  }
  removeTab(tab);
}

function save(owner: Owner): void {
  owner.saving ??= setTimeout(() => {
    owner.saving = null;
    // Incognito leaves nothing on the disk.
    const tabs = owner.tabs.filter((t) => t.profile !== INCOGNITO && t.profile !== TEST_PROFILE).map(({ id, url, title, profile, device }) => ({ id, url, title, profile, device: device && chosenDevice(device) }));
    op("browser.saveTabs", [owner.owner, tabs]).catch((e: Error) => console.warn(`[agetor:browser] tabs were not saved: ${e.message}`));
  }, SAVE_MS);
}

const shape = (tab: Tab): BrowserTab => {
  const { id, url, title, profile, page, waking, problem, agents, testSize, device } = tab;
  return {
    id, url, title, profile, agents,
    phone: [...tab.owner.panels].find((p) => p.phone && p.shown === tab)?.phone?.name ?? null,
    recording: page?.recorder != null || device?.filmed === true,
    size: device ? device.screen?.size ?? null : testSize ?? (page?.size ? { width: page.size.width, height: page.size.height } : null),
    loading: page ? page.state.loading : (waking !== null || device?.opening != null || device?.screen?.ready === false) && problem === null,
    canGoBack: page?.state.canGoBack ?? false,
    canGoForward: page?.state.canGoForward ?? false,
    problem: page ? page.state.problem : problem,
    checksHuman: page?.state.checksHuman ?? false,
    device: device && { ...chosenDevice(device), power: device.screen ? (device.screen.ready ? "on" : "starting") : device.opening ? "starting" : "off", landscape: device.screen?.landscape ?? false },
  };
};

/** The same address with other accounts. */
function setProfile(tab: Tab, profile: string): void {
  if (tab.profile === profile || tab.profile === TEST_PROFILE || tab.device) return;
  putToSleep(tab);
  leaveContext(tab);
  tab.profile = profile;
  tab.title = "";
  tab.problem = null;
  save(tab.owner);
  changed(tab.owner);
  for (const p of tab.owner.panels) if (p.shown === tab) p.again();
}

/** Go on with a tab's page in an ordinary Chrome window with the same accounts, and here again once that is closed. */
async function toWindow({ profile, url, device }: Tab): Promise<void> {
  if (!url || device || profile === INCOGNITO || profile === TEST_PROFILE || isInWindow(profile)) return;
  let failed: string | null = null;
  const over = openWindow(profile, url);
  for (const tab of allTabs()) if (tab.profile === profile && !tab.page) losePage(tab, { kind: "window" });
  try {
    const how = await over;
    // No page is opened while Agetor quits.
    if (how === "stopped") return;
    if (how === "failed") failed = "The Chrome window ended with an error.";
  } catch (e) {
    failed = `The Chrome window did not open: ${(e as Error).message}`;
  }
  for (const tab of allTabs()) if (tab.profile === profile && tab.problem?.kind === "window") {
    tab.problem = null;
    changed(tab.owner);
    for (const p of tab.owner.panels) if (p.shown === tab) {
      if (failed) p.line.send({ t: "notice", text: failed, url });
      p.again();
    }
  }
}

/** Tell the owner's panels how its tabs are, once for everything that changes together. */
function changed(owner: Owner): void {
  for (const p of owner.panels) p.refresh();
}

const onScreen = (tab: Tab): boolean => [...tab.owner.panels].some((p) => p.shown === tab);
const onComputer = (tab: Tab): boolean => [...tab.owner.panels].some((p) => p.shown === tab && !p.phone);

function tell(tab: Tab, message: BrowserServerMessage): void {
  for (const p of tab.owner.panels) if (p.shown === tab) p.line.send(message);
}

// ── a panel ─────────────────────────────────────────────────────────────────

/** What the user can still do in a tab a test runs in. */
const WHILE_TESTED: ReadonlySet<BrowserClientMessage["t"]> = new Set(["show", "drawn", "open", "close", "closeOthers", "reopen", "download"]);

/** An agent works on it. What it has begun counts as its own until it is done, also when the user does something meanwhile. */
const isDriven = (tab: Tab): boolean => tab.driving > 0 || tab.hand === "agent";

/** Something the user does in a page, and not only over it. */
const isByHand = (m: BrowserClientMessage): boolean =>
  m.t === "mouse" ? m.type === "down" : m.t === "key" ? m.down : m.t === "history" ? m.to !== "stop" : ["go", "text", "compose", "answer", "trust"].includes(m.t);

/** One that is on a phone. */
export interface PhonePanel {
  name: string;
  /** Whether another tab may come to its screen now. */
  mayTurn(): boolean;
  /** Its task or project was deleted. */
  gone(): void;
}

/** The browser on somebody's screen, over the tabs of one owner. */
export class Panel {
  shown: Tab | null = null;
  readonly line: PanelLine;
  readonly phone: PhonePanel | null;
  readonly #owner: Owner;
  #profiles: BrowserProfile[] = [];
  /** What a new tab starts with. */
  #standard = MAIN_PROFILE;
  #view: PageView | null = null;
  /** A picture is on its way or being drawn. */
  #pointAt: { x: number; y: number } | null = null;
  #pointing = false;
  #drawing = false;
  #next: Uint8Array<ArrayBuffer> | null = null;
  #telling = false;
  /** The mouse button or the finger that is down in the tab that is shown. */
  #held: Extract<BrowserClientMessage, { t: "mouse" }> | null = null;
  #pinning: ReturnType<typeof setTimeout> | null = null;
  /** The pins it was told last. */
  #pinned = "[]";

  constructor(owner: Owner, line: PanelLine, phone: PhonePanel | null = null) {
    this.#owner = owner;
    this.line = line;
    this.phone = phone;
    owner.panels.add(this);
    this.refresh();
    this.downloads();
  }

  setProfiles(profiles: BrowserProfile[], { profile: standard, devices }: BrowserStandard): void {
    this.#profiles = profiles;
    this.#standard = standard;
    this.line.send({ t: "profiles", profiles, standard, devices });
  }

  downloads(): void {
    this.line.send({ t: "download", download: downloadState(needsDownload()) });
  }

  /** Whether what others do may bring another tab to it. */
  get mayTurn(): boolean {
    return this.phone?.mayTurn() ?? true;
  }

  /** Its tab lost its page and is to get a new one. */
  again(): void {
    this.#put(this.shown);
  }

  #profile(asked: string | undefined): string | null {
    if (asked === undefined) return this.#standard;
    return asked === INCOGNITO || this.#profiles.some((p) => p.id === asked) ? asked : null;
  }

  refresh(): void {
    if (this.#telling) return;
    this.#telling = true;
    queueMicrotask(() => {
      this.#telling = false;
      if (this.#owner.panels.has(this)) this.line.send({ t: "tabs", tabs: this.#owner.tabs.map(shape), canReopen: this.#owner.closed.length > 0 });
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

  /** Where the comments on its page are now, soon and once for all that happens until then. */
  pins(): void {
    if (this.#owner.comments.length === 0 && this.#pinned === "[]") return;
    this.#pinning ??= setTimeout(() => void this.#pins().finally(() => {
      this.#pinning = null;
    }), PINS_MS);
  }

  async #pins(): Promise<void> {
    const tab = this.shown;
    const page = tab?.profile === TEST_PROFILE ? null : tab?.page;
    const here = page ? commentsOnPage(this.#owner.comments, page.state.url) : [];
    const { width, height } = page?.view ?? START_VIEW;
    const named = here.filter((c) => c.selector !== null);
    const rects = named.length && !page!.isAsking ? await page!.rectsOf(named.map((c) => c.selector!)).catch(() => []) : [];
    if (this.shown !== tab) return;
    const pins = here.flatMap(({ id, n, by, text, place, selector, with: has }): BrowserPin[] => {
      const rect = selector === null ? { x: 0, y: 0, width, height } : rects[named.findIndex((c) => c.id === id)];
      return rect && rect.x < width && rect.y < height && rect.x + rect.width > 0 && rect.y + rect.height > 0 ? [{ id, n, by, what: place.what, text, with: has, rect }] : [];
    });
    const now = JSON.stringify(pins);
    if (now === this.#pinned) return;
    this.#pinned = now;
    this.line.send({ t: "pins", pins });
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
    // Whose phone looks at which tab is in it.
    if (before !== tab) changed(this.#owner);
    if (before && before !== tab) {
      this.#letGo(before);
      before.usedAt = Date.now();
      if (!onScreen(before)) {
        before.picture = null;
        // An agent goes on in it, and is not to find it as narrow as a phone.
        void before.page?.show(null, this.phone ? START_VIEW : undefined).catch(() => {});
        before.device?.screen?.show(null);
      } else if (!this.phone && !onComputer(before)) for (const p of this.#owner.panels) if (p.shown === before) p.again();
    }
    // What the one before asked, and what is pinned on it, is not about the one that comes.
    this.line.send({ t: "ask", ask: tab?.page?.ask ?? null });
    this.pins();
    if (!tab) return;
    if (tab.picture) this.picture(tab.picture);
    const view = this.#view;
    // A page has one size, and that of the computer comes first.
    const mine = () => this.shown === tab && (!this.phone || !onComputer(tab));
    if (view && tab.device) {
      // One that failed waits for "Try again": a start takes long.
      if (tab.problem) return this.refresh();
      wakeDevice(tab, tab.device).then((screen) => mine() && screen.show(view)).catch(() => {});
    } else if (view) wake(tab).then((page) => (mine() ? page.show(view) : undefined)).catch(() => {});
    this.refresh();
  }

  /** What is down in a tab that leaves the screen comes up: nothing that follows is about it. */
  #letGo({ page, device }: Tab): void {
    const up = this.#held && ({ ...this.#held, type: "up", buttons: 0 } as const);
    this.#held = null;
    if (!up) return;
    if (device) device.screen?.input(up);
    else void page?.input(up).catch(() => {});
  }

  receive(m: BrowserClientMessage): void {
    // A tab of one that was deleted would be nobody's.
    if (!loaded.has(this.#owner)) return;
    const find = (id: string) => this.#owner.tabs.find((t) => t.id === id);
    const done = (work: Promise<unknown> | undefined) => void work?.catch(() => {});
    const about = "tab" in m && m.tab !== null ? find(m.tab) : this.shown;
    // The page is the test's.
    if (about?.profile === TEST_PROFILE && !WHILE_TESTED.has(m.t)) return;
    if (m.t === "mouse") this.#held = m.type === "down" ? m : m.buttons > 0 && this.#held ? { ...this.#held, x: m.x, y: m.y } : null;
    if (about?.device && this.#toDevice(m, about, about.device)) return;
    // Without a page there is nothing in it to click or type on yet.
    if (about && isByHand(m) && (about.page || m.t === "go" || m.t === "history")) {
      about.hand = "user";
      if (!isDriven(about)) void about.page?.setDriven(false);
      const to = m.t === "go" ? browserUrl(m.url) : m.t === "history" && m.to === "reload" ? about.url : null;
      // It would still tell the site that an agent works on it.
      if (to && about.page?.isDeaf) {
        putToSleep(about);
        about.url = to;
        return done(this.#again(about));
      }
    }
    const page = this.shown?.page;
    const pointer = page ?? this.shown?.device?.pointer;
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
        const profile = this.#profile(m.profile);
        if (url === null || profile === null) return;
        if (this.#isFull()) return;
        return this.bring(addTab(this.#owner, url, profile, this.#beside(m.after)));
      }
      case "profile": {
        const tab = find(m.tab);
        const profile = this.#profile(m.profile);
        return tab && profile ? setProfile(tab, profile) : undefined;
      }
      case "devices":
        return done(this.#devices());
      case "deviceLimit": {
        const limit = parseDeviceLimit(m.limit);
        return done((limit === null ? preferences.delete(DEVICE_LIMIT_PREF) : preferences.set(DEVICE_LIMIT_PREF, String(limit))).then(() => this.#devices()));
      }
      case "device":
        return done(this.#device(m));
      case "download":
        return void download();
      case "close": {
        const tab = find(m.tab);
        return tab && closeTab(tab);
      }
      case "closeOthers": {
        const kept = find(m.tab);
        if (!kept) return;
        const others = this.#owner.tabs.filter((t) => t !== kept && m.others.includes(t.id));
        // First, so that none of those that go is shown, and loaded, in between.
        for (const p of this.#owner.panels) if (p.shown && others.includes(p.shown)) p.bring(p.mayTurn ? kept : null);
        return others.forEach(closeTab);
      }
      case "duplicate": {
        const tab = find(m.tab);
        // An address like `blob:` is only its page's own.
        if (!tab || !browserUrl(tab.url)) return;
        // Its first page is on its way, and the sign-ins to share come with it.
        if (tab.profile === INCOGNITO && !tab.context && tab.waking) return done(tab.waking.then(() => this.#owner.panels.has(this) && this.receive(m)));
        if (this.#isFull()) return;
        const made = addTab(this.#owner, tab.url, tab.profile, besideOf(tab));
        // One in incognito goes on with the same sign-ins.
        joinContext(made, tab.context);
        return this.bring(made);
      }
      case "reopen": {
        if (this.#owner.closed.length === 0 || this.#isFull()) return;
        const { url, profile, at } = this.#owner.closed.pop()!;
        // Its profile can be deleted by now.
        return this.bring(addTab(this.#owner, url, this.#profile(profile) ?? MAIN_PROFILE, at));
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
      case "fit":
        return done(find(m.tab)?.page?.setSize(null).then(() => changed(this.#owner)));
      case "trust":
        return done(find(m.tab)?.page?.trustCertificate());
      case "window": {
        const tab = find(m.tab);
        return done(tab && (m.open ? toWindow(tab) : isInWindow(tab.profile) ? closeWindow(tab.profile) : this.#again(tab)));
      }
      case "copy":
        return void (page?.selectedText(m.cut) ?? Promise.resolve("")).catch(() => "").then((text) => this.line.send({ t: "copied", text }));
      case "answer":
        return done(page?.answer(m));
      case "point":
        this.#pointAt = m;
        return void this.#point();
      case "step":
        return done(pointer?.step(m.to).then((at) => this.line.send({ t: "pointed", at })));
      case "pick":
        this.#pointAt = null;
        return void (pointer?.pick(m.on) ?? Promise.resolve(null)).catch(() => null).then((picked) => this.line.send({ t: "picked", picked }));
      case "unpin": {
        const { owner } = this.#owner;
        return done(owner.kind === "task" ? op("browser.unpinComment", [owner.id, m.id]).then(() => commentsChanged(owner.id)) : undefined);
      }
      case "press": case "getTool": case "set":
        return;
      default:
        if (this.shown) this.shown.usedAt = Date.now();
        return done(page?.input(m));
    }
  }

  /** What the user does in a tab with a device. False for what is about the tab and not about what is in it. */
  #toDevice(m: BrowserClientMessage, tab: Tab, device: TabDevice): boolean {
    const { screen } = device;
    const done = (work: Promise<unknown> | undefined) => void work?.catch(() => {});
    switch (m.t) {
      case "show": case "drawn": case "open": case "close": case "closeOthers": case "reopen": case "download": case "devices": case "device": case "deviceLimit": case "point": case "step": case "pick":
        return false;
      case "history":
        if (m.to === "reload" && !screen) this.#again(tab).catch(() => {});
        return true;
      case "mouse": case "wheel": case "key": case "text":
        tab.usedAt = Date.now();
        device.pointer?.forget();
        screen?.input(m);
        return true;
      case "press":
        device.pointer?.forget();
        done(screen?.press(m.button));
        return true;
      case "set":
        void this.#set(tab, device, parseDeviceSettings(m.change));
        return true;
      case "getTool":
        if (tab.problem?.kind === "tool") void getTool(tab.problem.tool);
        return true;
      case "copy":
        void (screen?.copy(m.cut) ?? Promise.resolve("")).catch(() => "").then((text) => this.line.send({ t: "copied", text }));
        return true;
      default:
        return true;
    }
  }

  async #devices(): Promise<void> {
    const [found, limit] = await Promise.all([findDevices(), preferences.get(DEVICE_LIMIT_PREF)]);
    this.line.send({ t: "devices", found, use: { running: devicesInUse(), limit: parseDeviceLimit(limit) } });
  }

  async #set(tab: Tab, device: TabDevice, change: Partial<DeviceSettings>): Promise<void> {
    const notice = (text: string) => this.line.send({ t: "notice", text, url: null });
    const settings = await settingsOf({ device, user: tab.id }, change).catch((e: Error) => notice(`${device.name} did not take that: ${e.message}`));
    if (settings && this.shown === tab) this.line.send({ t: "settings", settings });
  }

  async #device({ tab: tabId, device, fresh, after }: Extract<BrowserClientMessage, { t: "device" }>): Promise<void> {
    const id = parseDeviceId(device);
    const there = id && (await findDevice(id));
    const found = there && chosenDevice(fresh === true ? { ...there, fresh } : there);
    if (!found) return this.line.send({ t: "notice", text: "This device is not on this computer any more.", url: null });
    if (!loaded.has(this.#owner)) return;
    const tab = this.#owner.tabs.find((t) => t.id === tabId);
    if (tab) return tab.device ? setDevice(tab, found) : undefined;
    if (this.#isFull()) return;
    const made = addTab(this.#owner, "", DEVICE_PROFILE, this.#beside(after));
    setDevice(made, found);
    this.bring(made);
  }

  /** Where a new tab goes: beside this one while it is there, or else at the end. */
  #beside(after: string | undefined): number | undefined {
    const tab = this.#owner.tabs.find((t) => t.id === after);
    return tab && besideOf(tab);
  }

  #isFull(): boolean {
    if (this.#owner.tabs.length < BROWSER_LIMITS.tabs) return false;
    this.line.send({ t: "notice", text: `There can be ${BROWSER_LIMITS.tabs} tabs here. Close one first.`, url: null });
    return true;
  }

  /** One question at a time, and then only about where the mouse is by then. */
  async #point(): Promise<void> {
    if (this.#pointing) return;
    this.#pointing = true;
    while (this.#pointAt) {
      const { x, y } = this.#pointAt;
      this.#pointAt = null;
      const at = await (this.shown?.page ?? this.shown?.device?.pointer)?.point(x, y).catch(() => null);
      this.line.send({ t: "pointed", at: at ?? null });
    }
    this.#pointing = false;
  }

  async #again(tab: Tab): Promise<void> {
    tab.problem = null;
    const on = [...this.#owner.panels].filter((p) => p.shown === tab);
    for (const p of on) p.again();
    if (on.length > 0) return;
    const page = tab.device ? wakeDevice(tab, tab.device) : wake(tab);
    changed(this.#owner);
    await page;
  }

  close(): void {
    this.#owner.panels.delete(this);
    this.#put(null);
    if (this.#pinning) clearTimeout(this.#pinning);
  }
}

function goTo(tab: Tab, url: string): void {
  tab.url = url;
  if (tab.page) void tab.page.go(url).catch(() => {});
  else void wake(tab).catch(() => {});
}

// ── for an agent ────────────────────────────────────────────────────────────

/** A tab as an agent has it. */
export interface AgentTab {
  id: string;
  profile: string;
  url: string;
  title: string;
  /** The user has it on the screen. */
  isShown: boolean;
  /** An agent opened it. */
  isAgents: boolean;
  /** Its page, made now when it sleeps. Somebody uses it from then on. */
  page(): Promise<LivePage>;
  /** Whatever an agent does in it goes through this: the page says that a program works on it, from before that until the user goes on in it. */
  drive(work: () => Promise<void>): Promise<void>;
  /** Begin a video of it. Whoever asked takes the video from the recorder and then tells the page. */
  record(): Promise<Recorder>;
  close(): void;
}

const forAgent = (tab: Tab): AgentTab => ({
  id: tab.id,
  profile: tab.profile,
  url: tab.url,
  title: tab.title,
  isShown: [...tab.owner.panels].some((p) => p.shown === tab),
  isAgents: tab.agents,
  page: () => {
    if (!tab.owner.tabs.includes(tab)) return Promise.reject(new Error("the tab was closed"));
    // One that crashed doesn't take in anything any more, not even who works on it.
    const crashed = tab.page?.state.problem?.kind === "crashed" ? tab.page : null;
    if (crashed) putToSleep(tab);
    if (!tab.page && !tab.waking) tab.hand = "agent";
    const page = wake(tab);
    if (!crashed) return page;
    for (const p of tab.owner.panels) if (p.shown === tab) p.again();
    return page.then(async (made) => {
      if (crashed.size) await made.setSize(crashed.size);
      return made;
    });
  },
  drive: async (work) => {
    tab.hand = "agent";
    tab.driving++;
    try {
      await tab.page?.setDriven(true);
      await work();
    } finally {
      tab.driving--;
      if (!isDriven(tab)) void tab.page?.setDriven(false);
    }
  },
  record: async () => {
    const page = await wake(tab);
    const recorder = await Recorder.start(await chromeOf(tab.profile, hooks), page.view);
    await page.record(recorder);
    return recorder;
  },
  close: () => removeTab(tab),
});

export const agentTabs = async (owner: BrowserOwner): Promise<AgentTab[]> => (await ownerOf(owner)).tabs.map(forAgent);

/** A new tab, which an open panel shows unless the user is in one of their own. Null when there are too many. */
export async function openAgentTab(owner: BrowserOwner, url: string, profile: string): Promise<AgentTab | null> {
  const o = await ownerOf(owner);
  if (o.tabs.length >= BROWSER_LIMITS.tabs) return null;
  const tab = addTab(o, url, profile);
  tab.agents = true;
  tab.hand = "agent";
  for (const p of o.panels) if (p.mayTurn && (!p.shown || p.shown.agents)) p.bring(tab);
  return forAgent(tab);
}

/** A tab with a phone or tablet, as an agent has it. */
export interface AgentDevice {
  id: string;
  device: ChosenDevice;
  /** Nobody uses it here, and another task or project does. */
  isLost: boolean;
  /** Started now when it doesn't run. Somebody uses it from then on. */
  open(): Promise<{ running: RunningDevice; screen: DeviceScreen }>;
  /** What the user points at is read again. */
  touched(): void;
  /** Somebody works on it out of sight, so that it doesn't fall asleep. False: it is not on any more. */
  used(): boolean;
  film(on: boolean): void;
  close(): void;
}

const isLost = (tab: Tab, { id, fresh, screen, opening }: TabDevice): boolean => !fresh && !screen && !opening && isDeviceTaken(tab.owner.owner, id);

const deviceForAgent = (tab: Tab, device: TabDevice): AgentDevice => ({
  id: tab.id,
  device: chosenDevice(device),
  isLost: isLost(tab, device),
  open: async () => {
    if (tab.device !== device || !tab.owner.tabs.includes(tab)) throw new Error("the tab was closed, or has another device");
    // Two tasks on one device would tap into each other's work.
    if (isLost(tab, device)) throw new Error("another task uses this device by now. Open one again: it is a fresh one of the same kind");
    const screen = await wakeDevice(tab, device);
    const running = await runningOf({ device, user: tab.id });
    if (!running) throw new Error("it was closed, or it crashed");
    return { running, screen };
  },
  touched: () => device.pointer?.forget(),
  used: () => {
    if (tab.device !== device || !device.screen || !tab.owner.tabs.includes(tab)) return false;
    tab.usedAt = Date.now();
    return true;
  },
  film: (on) => {
    device.filmed = on;
    changed(tab.owner);
  },
  close: () => removeTab(tab),
});

export const agentDevices = async (owner: BrowserOwner): Promise<AgentDevice[]> => (await ownerOf(owner)).tabs.flatMap((t) => (t.device ? [deviceForAgent(t, t.device)] : []));

/** Whether another task or project has it now. */
export const isDeviceTaken = (owner: BrowserOwner, id: string): boolean =>
  allTabs().some((t) => browserOwnerKey(t.owner.owner) !== browserOwnerKey(owner) && t.device?.id === id && !t.device.fresh && (t.device.screen !== null || t.device.opening !== null));

/** As {@link openAgentTab}, with a device. */
export async function openAgentDevice(owner: BrowserOwner, device: ChosenDevice): Promise<AgentDevice | null> {
  const o = await ownerOf(owner);
  if (o.tabs.length >= BROWSER_LIMITS.tabs) return null;
  const tab = addTab(o, "", DEVICE_PROFILE);
  tab.agents = true;
  setDevice(tab, device);
  for (const p of o.panels) if (p.mayTurn && (!p.shown || p.shown.agents)) p.bring(tab);
  return deviceForAgent(tab, tab.device!);
}

// ── for a test ──────────────────────────────────────────────────────────────

/** The tab in which the user sees the pages of a run, one after the other. */
export interface TestTab {
  /** A page the test opened. It is on the screen until the next one. */
  watch(chrome: PageSender, made: ChromePage, onPicture: (jpeg: string, view: PageView) => void): LivePage;
  gone(page: LivePage): void;
  close(): void;
}

/** `byUser`: they pressed Run, and want to see it. */
export async function openTestTab(owner: BrowserOwner, byUser: boolean): Promise<TestTab> {
  const o = await ownerOf(owner);
  const tab = addTab(o, "", TEST_PROFILE);
  tab.usedAt = Infinity;
  const open: LivePage[] = [];
  const bring = (page: LivePage | null) => {
    if (!o.tabs.includes(tab) || tab.page === page) return;
    void tab.page?.show(null).catch(() => {});
    tab.page = page;
    // The last picture stays until there is another.
    if (page) for (const p of o.panels) if (p.shown === tab) p.again();
    changed(o);
  };
  for (const p of o.panels) if (p.mayTurn && (!p.shown || p.shown.agents || byUser)) p.bring(tab);
  return {
    watch(chrome, made, onPicture) {
      const page = new LivePage(chrome, made, { ...hooksOf(tab), onWatched: onPicture }, true);
      open.push(page);
      void setUpWatched(chrome, made).then(() => Promise.all([page.begin(), page.film()])).catch(() => {});
      bring(page);
      return page;
    },
    gone(page) {
      open.splice(open.indexOf(page), 1);
      if (tab.page === page) bring(open.at(-1) ?? null);
    },
    close: () => removeTab(tab),
  };
}

// ── from outside ────────────────────────────────────────────────────────────

/** A download is the user's: it goes on without the panel that asked for it. */
async function download(): Promise<void> {
  const tell = () => {
    for (const o of loaded) for (const p of o.panels) p.downloads();
  };
  if (!(await downloadBrowser(tell))) return;
  for (const o of loaded) for (const p of o.panels) if (p.shown?.problem?.kind === "no-browser") p.again();
}

/** The user pressed Download for a program a device needs. */
async function getTool(tool: DeviceTool): Promise<void> {
  const panels = () => [...loaded].flatMap((o) => [...o.panels]);
  const got = await downloadTool(tool, () => panels().forEach((p) => p.line.send({ t: "tool", download: toolDownload() })));
  if (!got) return;
  for (const p of panels()) {
    if (p.shown?.problem?.kind !== "tool") continue;
    p.shown.problem = null;
    p.again();
  }
}

export async function openPanel(owner: BrowserOwner, line: PanelLine, phone: PhonePanel | null = null): Promise<Panel> {
  const [o, profiles, standard, comments] = await Promise.all([ownerOf(owner), saved.profiles(), saved.standardOf(owner), owner.kind === "task" ? shownComments(owner.id) : []]);
  o.comments = comments;
  const panel = new Panel(o, line, phone);
  panel.setProfiles(profiles, standard);
  return panel;
}

/** An agent pinned a comment on a page of this task, or its pipeline went on. */
export function commentsChanged(taskId: string): void {
  const o = [...loaded].find(({ owner, panels }) => panels.size > 0 && owner.kind === "task" && owner.id === taskId);
  if (!o) return;
  shownComments(taskId).then((comments) => {
    o.comments = comments;
    for (const p of o.panels) p.pins();
  }, (e: Error) => console.warn(`[agetor:browser] the comments on a page were not read: ${e.message}`));
}

/** After a profile, or the default of a project, was changed. */
export async function profilesChanged(): Promise<void> {
  const profiles = await saved.profiles();
  for (const tab of allTabs()) if (![INCOGNITO, TEST_PROFILE, DEVICE_PROFILE].includes(tab.profile) && !profiles.some((p) => p.id === tab.profile)) setProfile(tab, MAIN_PROFILE);
  await Promise.all([...loaded].filter((o) => o.panels.size > 0).map(async (o) => {
    const standard = await saved.standardOf(o.owner);
    for (const p of o.panels) p.setProfiles(profiles, standard);
  }));
}

/** Throw away what a profile kept. Its tabs stay where they are, signed out. */
export async function signOutProfile(profile: string): Promise<void> {
  const tabs = allTabs().filter((t) => t.profile === profile);
  for (const tab of tabs) putToSleep(tab);
  await op("browser.forgetGrants", [profile]);
  const empty = emptyProfile(profile);
  for (const { owner } of tabs) for (const p of owner.panels) if (p.shown?.profile === profile) p.again();
  await empty;
}

/** Its worktree goes, and so do the pages. `forget`: the task or project itself is gone. */
export async function closeBrowserOf(owner: BrowserOwner, { forget }: { forget: boolean }): Promise<void> {
  const key = browserOwnerKey(owner);
  const o = await owners.get(key)?.catch(() => null);
  if (!o) return;
  for (const tab of o.tabs) {
    putToSleep(tab);
    leaveContext(tab);
  }
  if (!forget) return;
  owners.delete(key);
  loaded.delete(o);
  if (o.saving) clearTimeout(o.saving);
  o.tabs = [];
  for (const p of [...o.panels]) p.phone?.gone();
}
