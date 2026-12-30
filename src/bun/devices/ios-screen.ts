// The screen of an iPhone or iPad: its live picture and what is done on it
// (docs/architecture/devices.md#ios).

import { BROWSER_MODIFIER } from "../../shared/browser.ts";
import type { DeviceButton } from "../../shared/device.ts";
import { fromUprightGlass, onUprightGlass } from "./glass.ts";
import { COMMAND, NAMED, OPTION, SHIFT, type Stroke, strokeOf, strokesOf } from "./hid.ts";
import { iosParts, type Parts } from "./parts.ts";
import { type DeviceInput, type DeviceScreen, InTurn, type ScreenHooks, type ScreenView, WheelFinger } from "./screen.ts";
import { type Orientation, partReader, SEND, type SimServer } from "./serve-sim.ts";
import { clipboardOf, setClipboard } from "./simctl.ts";

/** Quarter turns to the right that put its picture upright: that always comes as if the device stood. */
const TURNS: Record<Orientation, number> = { portrait: 0, landscape_left: 1, portrait_upside_down: 2, landscape_right: 3 };

/** A finger that goes down so near the lower edge takes the bar there, and with it leaves the app. */
const HOME_BAR = 0.93;
/** Its number for each edge of the glass: the one that is the lower edge now. */
const LOWER_EDGE: Record<Orientation, number> = { portrait: 3, landscape_left: 4, portrait_upside_down: 2, landscape_right: 1 };

const TYPED = 200;
const AGAIN_MS = 1000;
const READ_MS = 20_000;

export interface Simulated {
  udid: string;
  /** Pixels of the glass in one point. */
  scale: number;
  server: SimServer;
  started: Promise<unknown>;
}

export class IosScreen implements DeviceScreen {
  ready = false;
  readonly #sim: Simulated;
  readonly #hooks: ScreenHooks;
  readonly #turn = new InTurn();
  readonly #wheel: WheelFinger;
  readonly #onScreen: () => void;
  #stream: AbortController | null = null;
  #pressed = false;
  #closed = false;

  constructor(sim: Simulated, hooks: ScreenHooks) {
    this.#sim = sim;
    this.#hooks = hooks;
    this.#wheel = new WheelFinger(() => this.size, (type, x, y) => this.#touch(type, x, y));
    this.#onScreen = () => {
      this.#wheel.lift();
      hooks.onState();
    };
    sim.server.onScreen.add(this.#onScreen);
    void sim.server.closed.then(() => {
      if (this.#closed) return;
      this.close();
      hooks.onGone();
    });
    void sim.started.catch(() => {}).then(() => {
      this.ready = true;
      if (!this.#closed) hooks.onState();
    });
  }

  get landscape(): boolean {
    return TURNS[this.#sim.server.screen.orientation] % 2 === 1;
  }

  get size(): { width: number; height: number } {
    const { screen } = this.#sim.server;
    // Not known before it showed something. Then it is as large as a common one.
    const [width, height] = [Math.round((screen.width || 1206) / this.#sim.scale), Math.round((screen.height || 2622) / this.#sim.scale)];
    return this.landscape ? { width: height, height: width } : { width, height };
  }

  show(view: ScreenView | null): void {
    if (!view || this.#closed) {
      this.#stream?.abort();
      this.#stream = null;
    } else if (!this.#stream) void this.#watch((this.#stream = new AbortController()));
  }

  /** Its pictures have one size, that of the glass. One nobody has read yet is replaced by the next, there and not here. */
  async #watch(stream: AbortController): Promise<void> {
    const { url } = this.#sim.server;
    try {
      const res = await fetch(`${url}/stream.mjpeg`, { signal: stream.signal });
      if (!res.ok || !res.body) throw new Error(`the picture answered ${res.status}`);
      const read = partReader((jpeg) => {
        if (this.#stream !== stream) return;
        const { width, height } = this.size;
        this.#hooks.onFrame(jpeg, width, height, TURNS[this.#sim.server.screen.orientation]);
      });
      for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) read(part);
    } catch {
      /* again below, unless nobody looks any more */
    }
    if (this.#stream !== stream) return;
    await Bun.sleep(AGAIN_MS);
    if (this.#stream === stream && !this.#closed) void this.#watch(stream);
  }

  input(m: DeviceInput): void {
    if (m.t === "key") return this.#key(m);
    if (m.t === "text") return this.#type(m.text);
    if (m.t === "wheel") return this.#wheel.turn(m.x, m.y, m.dx, m.dy);
    if (m.type === "down" && m.button === "left") {
      this.#wheel.lift();
      this.#pressed = true;
      this.#touch("down", m.x, m.y, true);
    } else if (this.#pressed && (m.type === "move" || m.button === "left")) {
      this.#pressed = m.type === "move";
      this.#touch(m.type, m.x, m.y);
    }
  }

  #touch(type: "down" | "move" | "up", x: number, y: number, byHand = false): void {
    const { width, height } = this.size;
    const { orientation } = this.#sim.server.screen;
    const within = (v: number) => Math.min(Math.max(v, 0), 1);
    const [across, down] = [within(x / width), within(y / height)];
    const edge = byHand && down >= HOME_BAR ? { edge: LOWER_EDGE[orientation] } : {};
    this.#turn.do(async () => this.#sim.server.send(SEND.touch, { type: { down: "begin", move: "move", up: "end" }[type], ...onUprightGlass(across, down, orientation), ...edge }));
  }

  #stroke({ usage, shift, option }: Stroke, command = false): void {
    const held = [...(command ? [COMMAND] : []), ...(option ? [OPTION] : []), ...(shift ? [SHIFT] : [])];
    const key = (type: "down" | "up", which: number) => this.#sim.server.send(SEND.key, { type, usage: which });
    for (const which of [...held, usage]) key("down", which);
    for (const which of [usage, ...held.reverse()]) key("up", which);
  }

  #key(m: Extract<DeviceInput, { t: "key" }>): void {
    if (!m.down) return;
    const shift = (m.modifiers & BROWSER_MODIFIER.shift) !== 0;
    const command = (m.modifiers & (BROWSER_MODIFIER.ctrl | BROWSER_MODIFIER.meta)) !== 0;
    const named = Object.hasOwn(NAMED, m.key) ? NAMED[m.key]! : null;
    const letter = m.key.length === 1 ? strokeOf(m.key.toLowerCase()) : null;
    if (named !== null) this.#turn.do(async () => this.#stroke({ usage: named, shift }, command));
    else if (command && !m.text && letter) this.#turn.do(async () => this.#stroke({ ...letter, shift }, true));
    else if (m.text) this.#type(m.text);
  }

  #type(typed: string): void {
    const strokes = typed.length <= TYPED ? strokesOf(typed) : null;
    this.#turn.do(async () => {
      if (strokes) return strokes.forEach((s) => this.#stroke(s));
      await setClipboard(this.#sim.udid, typed);
      // The app in front hears of it a moment later, and until then has nothing to paste.
      await Bun.sleep(400);
      this.#stroke(strokeOf("v")!, true);
    });
  }

  copy(cut: boolean): Promise<string> {
    return this.#turn.ask(async () => {
      this.#stroke(strokeOf(cut ? "x" : "c")!, true);
      await Bun.sleep(400);
      return clipboardOf(this.#sim.udid);
    });
  }

  /** It is always told. */
  async refresh(): Promise<void> {}

  async parts(): Promise<Parts> {
    const { url } = this.#sim.server;
    const ask = async (what: string): Promise<unknown> => {
      const res = await fetch(`${url}/${what}`, { signal: AbortSignal.timeout(READ_MS) });
      if (!res.ok) throw new Error(`${what} answered ${res.status}`);
      return res.json();
    };
    const [got, front] = await Promise.all([ask("ax"), ask("foreground").catch(() => null)]);
    const app = (front as { bundleId?: unknown } | null)?.bundleId;
    const { size } = this;
    const { orientation } = this.#sim.server.screen;
    return iosParts(got, typeof app === "string" ? app : "", size, (r) => fromUprightGlass(r, size, orientation));
  }

  /** After the keys and touches that came before it. */
  press(button: DeviceButton): Promise<void> {
    return this.#turn.ask(async () => {
      if (button === "home") this.#sim.server.send(SEND.button, { button: "home" });
      if (button === "turn") this.#sim.server.send(SEND.orientation, { orientation: this.landscape ? "portrait" : "landscape_left" });
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#wheel.lift();
    this.#closed = true;
    this.#sim.server.onScreen.delete(this.#onScreen);
    this.show(null);
  }
}
