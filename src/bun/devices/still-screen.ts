// A simulator without its live picture: serve-sim builds on parts of Xcode that
// Apple doesn't document, and a new Xcode can change them
// (docs/architecture/devices.md#ios).

import type { Parts } from "./parts.ts";
import type { DeviceScreen, ScreenHooks, ScreenView } from "./screen.ts";

const EVERY_MS = 1000;
/** So often in a row there is no picture of one that is gone. */
const TRIES = 3;

export interface Still {
  /** A PNG of it now. */
  take(): Promise<Buffer>;
  /** Pixels of the glass in one point. */
  scale: number;
  started: Promise<unknown>;
  gone: Promise<unknown>;
  /** There is no picture of it any more. */
  lost(): void;
}

/** It can be looked at, and agents can use it: their way into it is Apple's own. */
export class StillScreen implements DeviceScreen {
  ready = false;
  size = { width: 402, height: 874 };
  readonly #still: Still;
  readonly #hooks: ScreenHooks;
  /** Null while nobody looks. */
  #look: object | null = null;
  #closed = false;

  constructor(still: Still, hooks: ScreenHooks, readonly lacks: string) {
    this.#still = still;
    this.#hooks = hooks;
    void still.gone.then(() => {
      if (this.#closed) return;
      this.close();
      hooks.onGone();
    });
    void still.started.catch(() => {}).then(() => {
      this.ready = true;
      if (!this.#closed) hooks.onState();
    });
  }

  get landscape(): boolean {
    return this.size.width > this.size.height;
  }

  async #take(): Promise<Buffer> {
    const png = await this.#still.take();
    // The size is in its head.
    const [width, height] = [16, 20].map((at) => Math.round(png.readUInt32BE(at) / this.#still.scale)) as [number, number];
    if (width !== this.size.width || height !== this.size.height) {
      this.size = { width, height };
      if (!this.#closed) this.#hooks.onState();
    }
    return png;
  }

  show(view: ScreenView | null): void {
    if (!view || this.#closed) this.#look = null;
    else if (!this.#look) void this.#watch((this.#look = {}));
  }

  async #watch(look: object): Promise<void> {
    for (let failed = 0; this.#look === look; await Bun.sleep(EVERY_MS)) {
      try {
        const png = await this.#take();
        failed = 0;
        if (this.#look === look) this.#hooks.onFrame(png, this.size.width, this.size.height, 0);
      } catch {
        if (++failed === TRIES) return this.#still.lost();
      }
    }
  }

  async refresh(): Promise<void> {
    await this.#take();
  }

  input(): void {}
  press(): Promise<void> {
    return Promise.reject(new Error(this.lacks));
  }
  copy(): Promise<string> {
    return Promise.reject(new Error(this.lacks));
  }
  parts(): Promise<Parts> {
    return Promise.reject(new Error(this.lacks));
  }

  close(): void {
    this.#closed = true;
    this.#look = null;
  }
}
