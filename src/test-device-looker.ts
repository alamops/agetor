// Somebody who looks at a device in the browser panel, for the tests.

import { type BrowserClientMessage, type BrowserFrame, type BrowserPicked, type BrowserServerMessage, type BrowserSpot, type BrowserTab, unpackBrowserFrame } from "./shared/browser.ts";
import type { DeviceSettings, DevicesFound, DevicesInUse } from "./shared/device.ts";

export class Looker {
  tabs: BrowserTab[] = [];
  shown: string | null = null;
  frames: BrowserFrame[] = [];
  found: DevicesFound[] | null = null;
  use: DevicesInUse | null = null;
  settings: DeviceSettings | null = null;
  copied = "";
  pointed: BrowserSpot | null = null;
  picked: BrowserPicked | null = null;
  notices: string[] = [];
  panel!: import("./bun/browser/tabs.ts").Panel;

  static async open(tabs: typeof import("./bun/browser/tabs.ts")): Promise<Looker> {
    const s = new Looker();
    const hear = (m: BrowserServerMessage) => {
      if (m.t === "tabs") s.tabs = m.tabs;
      else if (m.t === "shown") {
        s.shown = m.tab;
        s.show(m.tab);
      } else if (m.t === "devices") {
        s.found = m.found;
        s.use = m.use;
      } else if (m.t === "settings") s.settings = m.settings;
      else if (m.t === "copied") s.copied = m.text;
      else if (m.t === "pointed") s.pointed = m.at;
      else if (m.t === "picked") s.picked = m.picked;
      else if (m.t === "notice") s.notices.push(m.text);
    };
    s.panel = await tabs.openPanel({ kind: "crew", id: null }, {
      send: hear,
      sendFrame: (data) => {
        s.frames.push(unpackBrowserFrame(data.buffer));
        queueMicrotask(() => s.say({ t: "drawn" }));
      },
    });
    return s;
  }

  say(m: BrowserClientMessage): void {
    this.panel.receive(m);
  }

  show(tab: string | null): void {
    this.say({ t: "show", tab, width: 600, height: 400, scale: 1 });
  }

  get tab(): BrowserTab | undefined {
    return this.tabs.find((t) => t.id === this.shown);
  }

  mouse(type: "down" | "move" | "up", x: number, y: number): void {
    this.say({ t: "mouse", type, x, y, button: "left", buttons: 1, clicks: 1, modifiers: 0 });
  }

  key(key: string, more: { text?: string; modifiers?: number } = {}): void {
    this.say({ t: "key", down: true, key, code: "", keyCode: 0, text: "", modifiers: 0, location: 0, repeat: false, ...more });
  }
}

export async function until<T>(what: string, look: () => T | undefined | null | false, ms = 15_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) {
    const got = look();
    if (got) return got;
  }
  throw new Error(`never: ${what}`);
}
