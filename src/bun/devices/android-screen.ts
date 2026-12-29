// The screen of an Android device: its live picture and what is done on it
// (docs/architecture/devices.md#android).

import { BROWSER_MODIFIER } from "../../shared/browser.ts";
import type { DeviceButton } from "../../shared/device.ts";
import { quoted } from "./adb-shell.ts";
import type { Avd } from "./android-sdk.ts";
import type { Emulator } from "./emulator.ts";
import { bytes, floats, type GrpcStream, int, Message, text } from "./grpc.ts";
import { androidParts, type Parts } from "./parts.ts";
import { type DeviceInput, type DeviceScreen, InTurn, pixelsFor, type ScreenHooks, type ScreenView, WheelFinger } from "./screen.ts";

/** How the device is held: its `Rotation.SkinRotation`. */
const UPRIGHT = 0;
const ON_LEFT_SIDE = 1;
const UPSIDE_DOWN = 2;

/** Its `PhysicalModelValue.ROTATION`. */
const ROTATION = 1;

/** Android's `KeyEvent`. */
const KEYCODES = {
  Enter: 66, Backspace: 67, Delete: 112, Tab: 61, ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22, Home: 122, End: 123, PageUp: 92, PageDown: 93, Escape: 4,
} as const;
const WAKE = 224;
const LETTER_A = 29;
const [CTRL, SHIFT] = [113, 59];
const [CUT, COPY, PASTE] = [277, 278, 279];

const BUTTONS: Partial<Record<DeviceButton, number>> = { home: 3, back: KEYCODES.Escape, recents: 187 };

const STATE_MS = 500;
const ASK_MS = 30_000;
/** What is longer goes over the clipboard, which is faster. */
const TYPED = 200;
const CLIPBOARD_MS = 300;

/** Where a point of the turned picture is on the glass, which is counted as if the device stood upright. */
export function onGlass(x: number, y: number, rotation: number, { width, height }: { width: number; height: number }): { x: number; y: number } {
  if (rotation === UPRIGHT) return { x, y };
  if (rotation === UPSIDE_DOWN) return { x: width - x, y: height - y };
  return rotation === ON_LEFT_SIDE ? { x: width - y, y: x } : { x: y, y: height - x };
}

export class AndroidScreen implements DeviceScreen {
  ready = false;
  readonly #emulator: Emulator;
  readonly #avd: Avd;
  readonly #hooks: ScreenHooks;
  /** Pixels of the glass in one point. */
  readonly #scale: number;
  readonly #turn = new InTurn();
  readonly #wheel: WheelFinger;
  #rotation = UPRIGHT;
  #stream: GrpcStream | null = null;
  #view: ScreenView | null = null;
  /** The size of its pictures. */
  #asked = "";
  #pressed = false;
  /** The screen is off, as after a while without a touch. */
  #dark = false;
  #closed = false;
  #waiting: ReturnType<typeof setTimeout> | null = null;

  constructor(emulator: Emulator, avd: Avd, hooks: ScreenHooks) {
    this.#emulator = emulator;
    this.#avd = avd;
    this.#hooks = hooks;
    this.#scale = avd.density / 160;
    this.#wheel = new WheelFinger(() => this.size, (type, x, y) => this.#touch(type, x, y));
    void emulator.grpc.closed.then(() => {
      if (this.#closed) return;
      this.close();
      hooks.onGone();
    });
    void this.#start();
  }

  get landscape(): boolean {
    return this.#rotation % 2 === 1;
  }

  get size(): { width: number; height: number } {
    const [width, height] = [Math.round(this.#avd.width / this.#scale), Math.round(this.#avd.height / this.#scale)];
    return this.landscape ? { width: height, height: width } : { width, height };
  }

  async #start(): Promise<void> {
    if (this.#closed) return;
    const status = await this.#emulator.grpc.call("getStatus").catch(() => null);
    if (this.#closed) return;
    // Its third field: it has started.
    if (status?.int(3) && (await this.#isUp())) {
      if (this.#closed) return;
      this.ready = true;
      // It takes the emulator's touches for those of a pen. Without this a tap on a field opens a lesson in handwriting, which gets what is typed.
      this.#emulator.shell.run("settings put secure stylus_handwriting_enabled 0").catch(() => {});
      return this.#hooks.onState();
    }
    this.#waiting = setTimeout(() => void this.#start(), STATE_MS);
  }

  /** The emulator can say so before Android has all it needs for an app. Where its shell can't be asked, that has to do. */
  async #isUp(): Promise<boolean> {
    const said = await Promise.race([this.#emulator.shell.run("getprop sys.boot_completed").catch(() => "1"), Bun.sleep(ASK_MS).then(() => "1")]);
    return said.trim() === "1";
  }

  show(view: ScreenView | null): void {
    this.#view = view;
    const { width, height } = view ? pixelsFor(this.size, view) : { width: 0, height: 0 };
    if (this.#stream && this.#asked === `${width}x${height}`) return;
    this.#stream?.stop();
    this.#stream = null;
    if (!view || this.#closed) return;
    this.#asked = `${width}x${height}`;
    // As large as it is drawn. PNG is 0, the format it has when none is said.
    const stream = (this.#stream = this.#emulator.grpc.stream("streamScreenshot", [...int(3, width), ...int(4, height)], (data) => {
      if (this.#stream === stream) this.#took(new Message(data));
    }));
    stream.ended.catch(() => {
      if (this.#stream !== stream) return;
      this.#stream = null;
      setTimeout(() => !this.#stream && this.show(this.#view), STATE_MS);
    });
  }

  #took(image: Message): void {
    const png = image.bytes(4);
    this.#dark = png.length === 0;
    if (this.#dark) return;
    const rotation = image.message(1).message(2).int(1);
    if (rotation !== this.#rotation) {
      this.#wheel.lift();
      this.#rotation = rotation;
      this.#hooks.onState();
      this.show(this.#view);
    }
    if (!this.#view) return;
    const { width, height } = this.size;
    this.#hooks.onFrame(png, width, height, 0);
  }

  async refresh(): Promise<void> {
    // Only a picture tells it. A tiny one will do.
    if (!this.#view && !this.#closed) this.#took(await this.#emulator.grpc.call("getScreenshot", [...int(3, 16), ...int(4, 16)]));
  }

  input(m: DeviceInput): void {
    if (m.t === "key") return this.#key(m);
    if (m.t === "text") return this.#type(m.text);
    if (this.#dark && (m.t === "wheel" || m.type === "down")) return this.#turn.do(() => this.#press(WAKE));
    if (m.t === "wheel") return this.#wheel.turn(m.x, m.y, m.dx, m.dy);
    if (m.type === "down" && m.button === "left") {
      this.#wheel.lift();
      this.#pressed = true;
      this.#touch("down", m.x, m.y);
    } else if (this.#pressed && (m.type === "move" || m.button === "left")) {
      this.#pressed = m.type === "move";
      this.#touch(m.type, m.x, m.y);
    }
  }

  #touch(type: "down" | "move" | "up", x: number, y: number): void {
    const { width, height } = this.#avd;
    const at = onGlass(x * this.#scale, y * this.#scale, this.#rotation, { width, height });
    const within = (v: number, length: number) => Math.round(Math.min(Math.max(v, 0), length - 1));
    const touch = [...int(1, within(at.x, width)), ...int(2, within(at.y, height)), ...int(4, type === "up" ? 0 : 1)];
    const send = () => this.#emulator.grpc.call("sendTouch", bytes(1, touch));
    if (type === "move") this.#turn.move(send);
    else this.#turn.do(send);
  }

  /** Not over its line: a device that was made without a keyboard (`hw.keyboard=no`) says yes to that and does nothing. */
  #press(key: number, ...held: number[]): Promise<unknown> {
    return this.#emulator.shell.run(held.length ? `input keycombination ${[...held, key].join(" ")}` : `input keyevent ${key}`);
  }

  #key(m: Extract<DeviceInput, { t: "key" }>): void {
    if (!m.down) return;
    const { key } = m;
    const held = [...(m.modifiers & (BROWSER_MODIFIER.ctrl | BROWSER_MODIFIER.meta) ? [CTRL] : []), ...(m.modifiers & BROWSER_MODIFIER.shift ? [SHIFT] : [])];
    if (held.includes(CTRL) && /^[a-z]$/i.test(key) && !m.text) return this.#turn.do(() => this.#press(LETTER_A + key.toLowerCase().charCodeAt(0) - 97, ...held));
    if (Object.hasOwn(KEYCODES, key)) return this.#turn.do(() => this.#press(KEYCODES[key as keyof typeof KEYCODES], ...held));
    if (m.text) this.#type(m.text);
  }

  #type(typed: string): void {
    this.#turn.type(typed, async (all) => {
      // Its `%s` is a space.
      if (/^[\x20-\x7e]*$/.test(all) && !all.includes("%s") && all.length <= TYPED) return this.#emulator.shell.run(`input text ${quoted(all)}`);
      await this.#emulator.grpc.call("setClipboard", text(1, all));
      // It tells the system a moment later.
      await Bun.sleep(CLIPBOARD_MS);
      return this.#press(PASTE);
    });
  }

  copy(cut: boolean): Promise<string> {
    return this.#turn.ask(async () => {
      await this.#press(cut ? CUT : COPY);
      await Bun.sleep(CLIPBOARD_MS);
      return (await this.#emulator.grpc.call("getClipboard")).text(1);
    });
  }

  async parts(): Promise<Parts> {
    const xml = await this.#emulator.shell.run('f=$(mktemp) && uiautomator dump "$f" >/dev/null; cat "$f"; rm -f "$f"');
    return androidParts(xml, this.#scale, this.size);
  }

  async press(button: DeviceButton): Promise<void> {
    const key = BUTTONS[button];
    if (key) return void (await this.#press(key));
    // What its sensors say, as when a hand turns it.
    await this.#emulator.grpc.call("setPhysicalModel", [...int(1, ROTATION), ...bytes(3, floats(1, [0, 0, this.landscape ? 0 : 90]))]);
  }

  close(): void {
    if (this.#closed) return;
    this.#wheel.lift();
    this.#closed = true;
    if (this.#waiting) clearTimeout(this.#waiting);
    this.#stream?.stop();
    this.#stream = null;
  }
}
