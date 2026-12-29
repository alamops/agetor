// The tabs of a task or project on a phone (docs/architecture/live-view.md):
// one more panel over them, whose pictures are made small on the way.

import type { LiveMessages } from "@agetor/remote-protocol/live";
import { addressFrom, type BrowserAsk, type BrowserClientMessage, type BrowserFrame, type BrowserOwner, type BrowserProblem, type BrowserProfile, type BrowserServerMessage, type BrowserTab, INCOGNITO, problemText, TEST_PROFILE, unpackBrowserFrame } from "../../../shared/browser.ts";
import { buttonsOf, type DevicesFound, parseDeviceId, platformOf } from "../../../shared/device.ts";
import { START_VIEW } from "../../browser/page.ts";
import { chromeForPhones, openPanel, type Panel } from "../../browser/tabs.ts";
import { Shrinker } from "./shrinker.ts";

type Act = LiveMessages["live-act"]["act"];
type Show = Omit<LiveMessages["live-show"], "live">;

/** The way to the phone. */
export interface LiveLine {
  send<T extends "live-state" | "live-devices" | "live-note" | "live-picture">(type: T, body: Omit<LiveMessages[T], "live">): void;
  /** Bytes that wait to go out. */
  waiting(): number;
}

/** Nothing large changed for this long: it stands still. */
const SETTLE_MS = 350;
/** So many pictures may be on their way and not on the phone's screen. */
const UNDER_WAY = 2;
/** With more than this to send, the way is busy. */
const WAITING_BYTES = 24 * 1024;
const STEP_MS = 80;
/** The relay lets about 200 KB a second through, of which encryption takes a quarter, and the chat needs some. */
const BYTES_PER_MS = 110;
/** What may go out at once after a quiet time, such as the first picture of a page. */
const AHEAD_MS = 2500;
const AGAIN_MS = 2000;
/** The most pixels of a picture. */
const LARGEST = { width: 1600, height: 1800 };
/** Pixels for each point of a page as large as the phone, and as large as on a computer. */
const SHARP = 2;
const SHARP_WIDE = 1.5;
/** Changes that come together are told together. */
const STATE_MS = 60;
/** When a page has put the cursor where somebody tapped. */
const FOCUS_MS = 150;
const DOUBLE_MS = 350;

/** What Chrome calls the keys, and what they type. */
const KEYS: Record<Extract<Act, { kind: "key" }>["key"], [code: number, text: string]> = {
  Enter: [13, "\r"], Backspace: [8, ""], Delete: [46, ""], Tab: [9, ""], Escape: [27, ""], ArrowLeft: [37, ""], ArrowUp: [38, ""], ArrowRight: [39, ""], ArrowDown: [40, ""],
};

const cut = (text: string, length: number): string => text.slice(0, length).toWellFormed();

function problemOn(problem: BrowserProblem, url: string): string {
  // The way out of these is on the computer.
  if (problem.kind === "window") return "Its accounts are open in a Chrome window on the computer. Finish there.";
  if (problem.kind === "tool") return `This device needs ${problem.tool}. Download it on the computer.`;
  const { title, text } = problemText(problem, url);
  return problem.kind === "certificate" ? `${title}. Its certificate isn't trusted. You can open it on the computer.` : `${title}. ${text}`;
}

export class LiveView {
  readonly #line: LiveLine;
  #panel!: Panel;
  #tabs: BrowserTab[] = [];
  #profiles: BrowserProfile[] = [];
  #shown: string | null = null;
  #ask: BrowserAsk | null = null;
  #typing = false;
  /** The state it was told last. */
  #told = "";
  #telling: ReturnType<typeof setTimeout> | null = null;
  #looking: ReturnType<typeof setTimeout> | null = null;
  #over = false;

  /** The newest picture that was not made small yet. */
  #frame: BrowserFrame | null = null;
  /** What the last one was of. */
  #of: Pick<BrowserFrame, "tab" | "width" | "height"> | null = null;
  #shrinker: Promise<Shrinker> | null = null;
  #making = false;
  /** The phone has nothing of this tab. */
  #anew = true;
  /** When what is rough is sent again. */
  #settleAt: number | null = null;
  #mayAt = 0;
  /** Until when the way is paid for. */
  #paidTo = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #n = 0;
  readonly #underWay = new Set<number>();
  #saidNoChrome = false;

  /** Where the finger is that is down. */
  #finger: { x: number; y: number } | null = null;
  #tapped = { x: 0, y: 0, at: 0, times: 0 };

  private constructor(line: LiveLine) {
    this.#line = line;
  }

  static async open(owner: BrowserOwner, phone: { name: string; mayTurn(): boolean }, line: LiveLine): Promise<LiveView> {
    const view = new LiveView(line);
    view.#panel = await openPanel(owner, {
      send: (m) => view.#heard(m),
      sendFrame: (bytes) => view.#took(unpackBrowserFrame(bytes.buffer)),
    }, phone);
    return view;
  }

  get shown(): string | null {
    return this.#shown;
  }

  /** A finger is down on it. */
  get isTouched(): boolean {
    return this.#finger !== null;
  }

  // ── from the tabs ─────────────────────────────────────────────────────────

  #heard(m: BrowserServerMessage): void {
    switch (m.t) {
      case "tabs":
        this.#tabs = m.tabs;
        return this.#tell();
      case "profiles":
        this.#profiles = m.profiles;
        return this.#tell();
      case "shown":
        this.#turnTo(m.tab);
        return this.#tell();
      case "ask":
        this.#ask = m.ask;
        return this.#tell();
      case "notice":
        return this.#line.send("live-note", { text: cut(m.text, 1000) });
      case "devices":
        return this.#line.send("live-devices", { systems: m.found.map(systemFor) });
    }
  }

  #turnTo(tab: string | null): void {
    if (this.#shown === tab) return;
    this.#shown = tab;
    this.#anew = true;
    this.#frame = null;
    this.#settleAt = null;
    this.#typing = false;
    this.#finger = null;
    if (tab) this.#look();
  }

  #tell(): void {
    this.#telling ??= setTimeout(() => {
      this.#telling = null;
      const state = { tabs: this.#tabs.slice(0, 50).map((t) => this.#tab(t)), shown: this.#shown, ask: this.#ask && askFor(this.#ask), typing: this.#typing };
      const told = JSON.stringify(state);
      if (told === this.#told) return;
      this.#told = told;
      this.#line.send("live-state", state);
    }, STATE_MS);
  }

  #tab(t: BrowserTab): LiveMessages["live-state"]["tabs"][number] {
    return {
      id: t.id, title: cut(t.title, 300), address: cut(t.url, 4000), agents: t.agents, loading: t.loading, canGoBack: t.canGoBack, canGoForward: t.canGoForward,
      accounts: t.device ? null : t.profile === INCOGNITO ? "Incognito" : t.profile === TEST_PROFILE ? "Test" : cut(this.#profiles.find((p) => p.id === t.profile)?.name ?? "", 40),
      problem: t.problem && cut(problemOn(t.problem, t.url), 1000),
      watchOnly: t.profile === TEST_PROFILE,
      device: t.device && { platform: platformOf(t.device.id), os: cut(t.device.os, 100), buttons: buttonsOf(platformOf(t.device.id)) },
    };
  }

  /** Whether a field has the cursor now, for the keyboard of the phone. */
  #look(): void {
    if (this.#looking) clearTimeout(this.#looking);
    this.#looking = setTimeout(() => {
      this.#looking = null;
      const page = this.#panel.shown?.page;
      void (page?.isTyping() ?? Promise.resolve(false)).catch(() => false).then((typing) => {
        if (this.#over || page !== this.#panel.shown?.page || typing === this.#typing) return;
        this.#typing = typing;
        this.#tell();
      });
    }, FOCUS_MS);
  }

  // ── pictures ──────────────────────────────────────────────────────────────

  #took(frame: BrowserFrame): void {
    // The next one always comes, and the newest is what counts.
    this.#panel?.receive({ t: "drawn" });
    if (this.#over) return;
    // The picture of a tab that comes by itself is here before the word that it does.
    this.#turnTo(frame.tab);
    this.#frame = frame;
    this.#pump();
  }

  #later(ms: number): void {
    this.#timer ??= setTimeout(() => {
      this.#timer = null;
      this.#pump();
    }, ms);
  }

  /** Make the next picture when there is one and the way is free. */
  #pump(): void {
    if (this.#over || this.#making || this.#underWay.size >= UNDER_WAY || (!this.#frame && this.#settleAt === null)) return;
    const now = Date.now();
    const at = Math.max(this.#mayAt, this.#paidTo - AHEAD_MS, this.#frame ? 0 : this.#settleAt!);
    if (at > now) return this.#later(at - now);
    if (this.#line.waiting() > WAITING_BYTES) return this.#later(STEP_MS / 2);
    this.#making = true;
    void this.#make(now).finally(() => {
      this.#making = false;
      this.#pump();
    });
  }

  async #make(now: number): Promise<void> {
    const frame = this.#frame;
    this.#frame = null;
    if (frame) this.#of = frame;
    const of = this.#of;
    if (!of) return void (this.#settleAt = null);
    this.#mayAt = now + STEP_MS;
    const still = this.#settleAt !== null && now >= this.#settleAt;
    try {
      const shrinker = await (this.#shrinker ??= chromeForPhones().then((chrome) => Shrinker.start(chrome)));
      const part = await shrinker.shrink(frame, LARGEST, { anew: this.#anew, still });
      if (this.#over) return;
      if (of.tab !== this.#shown) return void (this.#anew = true);
      this.#anew = false;
      if (part?.rough) this.#settleAt = Date.now() + SETTLE_MS;
      else if (still) this.#settleAt = null;
      if (!part) return;
      const { webp: bytes, rough: _, width: partWidth, height: partHeight, ...place } = part;
      this.#underWay.add(++this.#n);
      this.#paidTo = Math.max(this.#paidTo, Date.now()) + bytes.length / BYTES_PER_MS;
      this.#line.send("live-picture", { tab: of.tab, n: this.#n, width: of.width, height: of.height, ...place, partWidth, partHeight, bytes });
    } catch (e) {
      void this.#shrinker?.then((s) => s.close()).catch(() => {});
      this.#shrinker = null;
      if (this.#over) return;
      this.#anew = true;
      this.#frame ??= frame;
      this.#mayAt = Date.now() + AGAIN_MS;
      if (this.#saidNoChrome) return;
      this.#saidNoChrome = true;
      console.warn(`[agetor:live] no pictures for a phone: ${(e as Error).message}`);
      this.#line.send("live-note", { text: "There are no pictures: the computer needs Chrome or Edge for them." });
    }
  }

  // ── from the phone ────────────────────────────────────────────────────────

  show({ tab: asked, width, height, scale, wide }: Show): void {
    const there = this.#tabs.find((t) => t.id === asked);
    const tab = there?.id ?? null;
    const page = wide && !there?.device ? { ...START_VIEW, scale: SHARP_WIDE } : { width, height, scale: Math.min(scale, SHARP, Math.max(1, Math.min(LARGEST.width / width, LARGEST.height / height))) };
    this.#turnTo(tab);
    this.#panel.receive({ t: "show", tab, ...page });
    this.#tell();
  }

  drawn(n: number): void {
    // They come in order.
    for (const m of this.#underWay) if (m <= n) this.#underWay.delete(m);
    this.#pump();
  }

  act(act: Act): void {
    const say = (m: BrowserClientMessage) => this.#panel.receive(m);
    const mouse = (type: "down" | "up" | "move", x: number, y: number, held: boolean, clicks: number) =>
      say({ t: "mouse", type, x, y, button: held || type !== "move" ? "left" : "none", buttons: held ? 1 : 0, clicks, modifiers: 0 });
    switch (act.kind) {
      case "tap": {
        const { x, y } = act;
        const again = Date.now() - this.#tapped.at < DOUBLE_MS && Math.hypot(x - this.#tapped.x, y - this.#tapped.y) < 20;
        this.#tapped = { x, y, at: Date.now(), times: again ? this.#tapped.times + 1 : 1 };
        const { times } = this.#tapped;
        mouse("move", x, y, false, 0);
        mouse("down", x, y, true, times);
        mouse("up", x, y, false, times);
        return this.#look();
      }
      case "touch":
        if (act.phase !== "down" && !this.#finger) return;
        if (act.phase === "down" && !this.#finger) mouse("move", act.x, act.y, false, 0);
        this.#finger = act.phase === "up" ? null : { x: act.x, y: act.y };
        mouse(act.phase, act.x, act.y, act.phase !== "up", act.phase === "move" ? 0 : 1);
        return act.phase === "up" ? this.#look() : undefined;
      case "scroll":
        return say({ t: "wheel", x: act.x, y: act.y, dx: act.dx, dy: act.dy, modifiers: 0 });
      case "text":
        return say({ t: "text", text: act.text });
      case "key": {
        const [keyCode, text] = KEYS[act.key];
        const key = { t: "key", key: act.key, code: act.key, keyCode, modifiers: 0, location: 0, repeat: false } as const;
        say({ ...key, down: true, text });
        say({ ...key, down: false, text: "" });
        return this.#look();
      }
      case "press":
        return say({ t: "press", button: act.button });
      case "go": case "open": {
        const url = act.address.trim() ? addressFrom(act.address) : act.kind === "open" ? "" : null;
        if (url === null) return this.#line.send("live-note", { text: "Only http and https addresses open here." });
        return say(act.kind === "open" ? { t: "open", url } : { t: "go", tab: act.tab, url });
      }
      case "move":
        return say({ t: "history", tab: act.tab, to: act.to });
      case "close":
        return say({ t: "close", tab: act.tab });
      case "answer": {
        const accept = act.accept && this.#ask?.kind !== "files";
        return say({ t: "answer", ask: act.ask, accept, ...(accept && act.choice !== null ? { choice: [act.choice] } : {}), ...(act.text !== null ? { text: act.text } : {}) });
      }
      case "devices":
        return say({ t: "devices" });
      case "device": {
        const device = parseDeviceId(act.device);
        return device ? say({ t: "device", tab: null, device, fresh: act.fresh }) : undefined;
      }
    }
  }

  close(): void {
    if (this.#over) return;
    // Nobody is there to lift it.
    if (this.#finger) this.act({ kind: "touch", phase: "up", ...this.#finger });
    this.#over = true;
    for (const timer of [this.#telling, this.#looking, this.#timer]) if (timer) clearTimeout(timer);
    this.#panel.close();
    void this.#shrinker?.then((s) => s.close()).catch(() => {});
  }
}

function askFor(ask: BrowserAsk): NonNullable<LiveMessages["live-state"]["ask"]> {
  if (ask.kind === "files") return { kind: "files", id: ask.id };
  if (ask.kind === "dialog") return { kind: "dialog", id: ask.id, type: ask.type, message: cut(ask.message, 5000), value: cut(ask.value, 5000) };
  return { kind: "choose", id: ask.id, options: ask.options.slice(0, 500).map((o) => ({ label: cut(o.label, 300), group: o.group && cut(o.group, 300), selected: o.selected, disabled: o.disabled })) };
}

const systemFor = (found: DevicesFound): LiveMessages["live-devices"]["systems"][number] => ({
  platform: found.platform,
  missing: found.missing && cut(found.missing, 1000),
  devices: found.devices.slice(0, 200).map((d) => ({ id: d.id, name: cut(d.name, 300), os: cut(d.os, 100), running: d.running })),
});
