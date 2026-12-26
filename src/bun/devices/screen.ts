// What a tab with a device can do, whichever system the device has
// (docs/architecture/devices.md#a-device-in-a-tab).

import type { BrowserClientMessage } from "../../shared/browser.ts";
import type { DeviceButton } from "../../shared/device.ts";
import type { Parts } from "./parts.ts";

/** The panel it is drawn in, and how many of the screen's pixels one of the panel's has. */
export interface ScreenView {
  width: number;
  height: number;
  scale: number;
}

interface Size {
  width: number;
  height: number;
}

/** How large its pictures have to be. The panel draws it whole, and never larger than it is. */
export function pixelsFor(size: Size, view: ScreenView): Size {
  const by = Math.min(1, view.width / size.width, view.height / size.height) * view.scale;
  return { width: Math.round(size.width * by), height: Math.round(size.height * by) };
}

/** What the user does on the picture, in the points of the device. */
export type DeviceInput = Extract<BrowserClientMessage, { t: "mouse" | "wheel" | "key" | "text" }>;

export interface ScreenHooks {
  /** Its size in points, as it is held now. `turn`: the quarter turns to the right that put the picture upright. */
  onFrame(image: Uint8Array, width: number, height: number, turn: number): void;
  /** It was turned, or has started. */
  onState(): void;
  /** It is not there any more: somebody ended it, or it crashed. */
  onGone(): void;
}

export interface DeviceScreen {
  /** Its system runs, and not only the device. */
  readonly ready: boolean;
  /** Why it can only be looked at. */
  readonly lacks?: string;
  readonly landscape: boolean;
  readonly size: Size;
  /** Send pictures of it for this view, or none. */
  show(view: ScreenView | null): void;
  input(m: DeviceInput): void;
  press(button: DeviceButton): Promise<void>;
  /** The text that is selected on it. */
  copy(cut: boolean): Promise<string>;
  /** What is on it now, for a comment. */
  parts(): Promise<Parts>;
  /** How it is held is known, also while nobody looks at it. */
  refresh(): Promise<void>;
  /** Let go of it. The device itself goes on. */
  close(): void;
}

const LIFT_MS = 90;
/** So far from an edge that it doesn't pull in what the system has there. */
const EDGE = 0.06;

/**
 * A finger that does what a wheel is for: it goes down where the pointer is, follows the wheel, and is lifted when that stands
 * still. At the edge of the screen it is lifted and put down again.
 */
export class WheelFinger {
  #at: { x: number; y: number } | null = null;
  #lift: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly size: () => Size,
    private readonly touch: (type: "down" | "move" | "up", x: number, y: number) => void,
  ) {}

  turn(x: number, y: number, dx: number, dy: number): void {
    const { width, height } = this.size();
    const within = (at: number, length: number) => Math.min(Math.max(at, length * EDGE), length * (1 - EDGE));
    const start = { x: within(x, width), y: within(y, height) };
    if (!this.#at) this.touch("down", start.x, start.y);
    this.#at ??= start;
    const to = { x: this.#at.x - dx, y: this.#at.y - dy };
    const at = { x: within(to.x, width), y: within(to.y, height) };
    this.touch("move", at.x, at.y);
    this.#at = at;
    if (this.#lift) clearTimeout(this.#lift);
    if (at.x !== to.x || at.y !== to.y) return this.lift();
    this.#lift = setTimeout(() => this.lift(), LIFT_MS);
  }

  lift(): void {
    if (this.#lift) clearTimeout(this.#lift);
    this.#lift = null;
    if (this.#at) this.touch("up", this.#at.x, this.#at.y);
    this.#at = null;
  }
}

/** Does one thing after the other. */
export class InTurn {
  #last: Promise<unknown> = Promise.resolve();
  /** The last one, while it waits and may still become more. */
  #waiting: { kind: string; value: unknown } | null = null;

  do(work: () => Promise<unknown>): void {
    this.#waiting = null;
    this.#last = this.#last.then(work).catch(() => {});
  }

  /** The same, for what somebody waits for. */
  ask<T>(work: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => this.do(() => work().then(resolve, reject)));
  }

  /** Of moves that wait with nothing between them, only the newest is done. */
  move(work: () => Promise<unknown>): void {
    this.#joined("move", work, (_, newest) => newest, (newest) => newest());
  }

  /** Letters that wait are typed together. */
  type(letters: string, work: (all: string) => Promise<unknown>): void {
    this.#joined("type", letters, (before, more) => before + more, work);
  }

  #joined<T>(kind: string, value: T, join: (before: T, more: T) => T, work: (all: T) => Promise<unknown>): void {
    if (this.#waiting?.kind === kind) {
      this.#waiting.value = join(this.#waiting.value as T, value);
      return;
    }
    const next = { kind, value };
    this.do(() => {
      if (this.#waiting === next) this.#waiting = null;
      return work(next.value);
    });
    this.#waiting = next;
  }
}
