// A video of a page: its moving picture with the pointer drawn on it, made
// into a file by a page of its own in the same Chrome
// (docs/architecture/browser.md#videos).

import { mkdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { dataDir } from "../db-path.ts";
import type { Chrome } from "./chrome.ts";
import { type Encoded, mp4 } from "./mp4.ts";
import type { PageView } from "./page.ts";

export interface Video {
  mp4: Buffer;
  /** Its last picture. */
  poster: Buffer;
  width: number;
  height: number;
  seconds: number;
}

/** The longer side of a video. */
const LONGEST = 1440;
/** The shortest time between two pictures. */
const STEP_MS = 40;
/** A page that stands still while the agent thinks does so for this long in the video. */
const STILL_MS = 1200;
/** After something was done on the page, what it does by itself is taken up for this long: not what blinks while the agent thinks. */
const AWAKE_MS = 1500;
/** What the last picture gets. */
const END_MS = 1500;
/** An encoder that says nothing for this long is not going to. */
const ENCODER_MS = 10_000;
/** Nothing is added after this much video. */
export const LONGEST_VIDEO_MS = 3 * 60_000;
/** How long the pointer takes to its next place, and a press shows. */
const GLIDE_MS = 280;
const PRESS_MS = 350;

/** Runs in the page that makes the file. Encoding needs an address Chrome trusts, which a file has and about:blank has not. */
const PAGE = `<!doctype html><script>
let encoder, canvas, ctx, image, codec, how, setup = "", pictures = [], count = 0;
const text = (bytes) => { let s = ""; for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768)); return btoa(s); };
// Some encoders say yes and then never answer: a Mac's own does so in a virtual machine.
const inTime = (work, what) => {
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error("the encoder (" + codec + ", " + how + ") never " + what + ", at picture " + count)), ${ENCODER_MS}); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
};
async function start(width, height) {
  const h264 = ["avc1.640028", "avc1.4D0028", "avc1.42E028"];
  // Chrome's own encoder first, which is the same on every computer and quick enough for this.
  for (const [c, by] of [...h264.map((c) => [c, "prefer-software"]), ...h264.map((c) => [c, "no-preference"]), ["vp09.00.40.08", "no-preference"]]) {
    const config = { codec: c, width, height, bitrate: 2e6, framerate: 25, latencyMode: "realtime", hardwareAcceleration: by, ...(c.startsWith("avc1") ? { avc: { format: "avc" } } : {}) };
    if (!(await VideoEncoder.isConfigSupported(config).catch(() => ({}))).supported) continue;
    codec = c;
    how = by;
    encoder = new VideoEncoder({
      output: (chunk, meta) => {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        if (meta?.decoderConfig?.description && !setup) setup = text(new Uint8Array(meta.decoderConfig.description.buffer ?? meta.decoderConfig.description));
        pictures.push([chunk.type === "key" ? 1 : 0, chunk.timestamp, text(data)]);
      },
      error: (e) => { encoder.failed = String(e); },
    });
    encoder.configure(config);
    canvas = new OffscreenCanvas(width, height);
    ctx = canvas.getContext("2d");
    return true;
  }
  return false;
}
async function draw(at, jpeg, view, pointer, press) {
  if (encoder.failed) throw new Error(encoder.failed);
  if (jpeg) {
    const bytes = Uint8Array.from(atob(jpeg), (c) => c.charCodeAt(0));
    image?.close();
    image = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
  }
  if (!image) return;
  // As large as it fits. The page can have changed its size meanwhile.
  const scale = Math.min(canvas.width / view.width, canvas.height / view.height);
  const [w, h] = [view.width * scale, view.height * scale];
  const [x, y] = [(canvas.width - w) / 2, (canvas.height - h) / 2];
  ctx.fillStyle = "#18181b";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, x, y, w, h);
  if (pointer) {
    ctx.save();
    ctx.translate(x + pointer.x * scale, y + pointer.y * scale);
    if (press > 0) {
      ctx.beginPath();
      ctx.arc(0, 0, (10 + 14 * (1 - press)) * Math.max(1, scale), 0, 7);
      ctx.fillStyle = "rgba(37, 99, 235, " + 0.45 * press + ")";
      ctx.fill();
    }
    const s = 1.25 * Math.max(1, scale);
    ctx.scale(s, s);
    ctx.fillStyle = "#111";
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 1.5;
    ctx.stroke(ARROW);
    ctx.fill(ARROW);
    ctx.restore();
  }
  // One that can stand alone now and then, so that a player can jump.
  const picture = new VideoFrame(canvas, { timestamp: at });
  encoder.encode(picture, { keyFrame: count++ % 50 === 0 });
  picture.close();
  if (encoder.encodeQueueSize > 4) await inTime(new Promise((r) => encoder.addEventListener("dequeue", r, { once: true })), "took more pictures");
}
const ARROW = new Path2D("M0 0 L0 16 L4 12.5 L6.6 18.5 L9.3 17.3 L6.7 11.5 L12 11.5 Z");
async function stop() {
  await inTime(encoder.flush(), "finished");
  if (encoder.failed) throw new Error(encoder.failed);
  const poster = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 });
  return JSON.stringify({ codec, setup, pictures, poster: text(new Uint8Array(await poster.arrayBuffer())) });
}
</script>`;

/** Chrome's encoders want even numbers. */
const even = (v: number): number => Math.max(2, Math.round(v / 2) * 2);

type Ask = <T>(expression: string) => Promise<T>;

export class Recorder {
  readonly #ask: Ask;
  readonly #close: () => void;
  readonly #size: { width: number; height: number };
  /** Called when nothing more can be added. */
  onOver: (() => void) | null = null;
  #image: { jpeg: string; view: PageView } | null = null;
  #new = false;
  #pointer: { x: number; y: number } | null = null;
  #from: { x: number; y: number; at: number } | null = null;
  #pressed = -Infinity;
  /** The pointer moved or pressed, and was not yet drawn at rest. */
  #restless = false;
  #awakeUntil = Date.now() + AWAKE_MS;
  /** Where the video is, and when the last picture was drawn. */
  #at = 0;
  #last: number | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #drawing: Promise<void> | null = null;
  #done = false;
  #failed: unknown = null;

  private constructor(ask: Ask, close: () => void, size: { width: number; height: number }) {
    this.#ask = ask;
    this.#close = close;
    this.#size = size;
  }

  static async start(chrome: Pick<Chrome, "open" | "send">, view: PageView): Promise<Recorder> {
    const folder = path.join(dataDir, "browser");
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const file = path.join(folder, "recorder.html");
    await Bun.write(file, PAGE);
    const { targetId, sessionId } = await chrome.open();
    const close = () => void chrome.send("Target.closeTarget", { targetId }).catch(() => {});
    const ask = async <T>(expression: string): Promise<T> => {
      const { result, exceptionDetails: e } = await chrome.send<{ result: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (e) throw new Error(e.exception?.description?.split("\n")[0] ?? e.text);
      return result.value;
    };
    try {
      const { errorText } = await chrome.send<{ errorText?: string }>("Page.navigate", { url: pathToFileURL(file).href }, sessionId);
      if (errorText) throw new Error(errorText);
      const scale = Math.min(view.scale, LONGEST / Math.max(view.width, view.height));
      const size = { width: even(view.width * scale), height: even(view.height * scale) };
      // It is there once its script ran.
      if (!(await ask<boolean>(`new Promise((r) => document.readyState === "complete" ? r() : addEventListener("load", r)).then(() => start(${size.width}, ${size.height}))`))) throw new Error("this browser can't make videos");
      return new Recorder(ask, close, size);
    } catch (e) {
      close();
      throw e;
    }
  }

  get full(): boolean {
    return this.#at >= LONGEST_VIDEO_MS;
  }

  /** Something is done on the page, for as long as `work` takes and a moment longer. */
  async during<T>(work: Promise<T>): Promise<T> {
    this.#wake(Infinity);
    try {
      return await work;
    } finally {
      this.#awakeUntil = Date.now() + AWAKE_MS;
    }
  }

  /** Take up all that happens from now on. */
  always(): void {
    this.#wake(Infinity);
  }

  #wake(until: number): void {
    this.#awakeUntil = Math.max(this.#awakeUntil, until);
    if (this.#new) this.#soon();
  }

  /** The page changed. */
  frame(jpeg: string, view: PageView): void {
    this.#image = { jpeg, view };
    this.#new = true;
    if (Date.now() < this.#awakeUntil) this.#soon();
  }

  /** The mouse went somewhere, at once. In the video it goes there, so that one can follow it: wait this long before it presses. */
  moveTo(x: number, y: number): number {
    if (this.#pointer?.x === x && this.#pointer.y === y) return 0;
    this.#from = this.#pointer && { ...this.#pointer, at: Date.now() };
    this.#wake(Date.now() + AWAKE_MS);
    this.#pointer = { x, y };
    this.#restless = true;
    this.#soon();
    return this.#from ? GLIDE_MS : 0;
  }

  press(): void {
    this.#pressed = Date.now();
    this.#restless = true;
    this.#soon();
  }

  #moving(now: number): boolean {
    return now - this.#pressed < PRESS_MS || (this.#from !== null && now - this.#from.at < GLIDE_MS);
  }

  #soon(): void {
    if (this.#timer || this.#drawing || this.#done || this.full) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#drawing = this.#draw().catch((e: unknown) => {
        // Its page or Chrome is gone, or the encoder is: `stop` says so.
        this.#failed = e;
        this.#done = true;
      }).finally(() => {
        this.#drawing = null;
        if ((this.#new && Date.now() < this.#awakeUntil) || this.#moving(Date.now())) this.#soon();
        else if (this.#restless) {
          this.#restless = false;
          this.#soon();
        }
      });
    }, Math.max(0, STEP_MS - (Date.now() - (this.#last ?? 0))));
  }

  async #draw(): Promise<void> {
    const image = this.#image;
    if (!image || this.full) return;
    const now = Date.now();
    if (this.#last !== null) this.#at += Math.min(STILL_MS, now - this.#last);
    this.#last = now;
    if (this.full) this.onOver?.();
    let at = this.#pointer;
    if (at && this.#from) {
      const t = Math.min(1, (now - this.#from.at) / GLIDE_MS);
      const part = t * (2 - t);
      at = { x: this.#from.x + (at.x - this.#from.x) * part, y: this.#from.y + (at.y - this.#from.y) * part };
    }
    const press = Math.max(0, 1 - (now - this.#pressed) / PRESS_MS);
    const jpeg = this.#new ? image.jpeg : null;
    this.#new = false;
    const { width, height } = image.view;
    await this.#ask(`draw(${this.#at * 1000}, ${JSON.stringify(jpeg)}, ${JSON.stringify({ width, height })}, ${JSON.stringify(at)}, ${press})`);
  }

  /** The video until now. Null when the page never showed anything. */
  async stop(): Promise<Video | null> {
    try {
      // What is under way, and what came meanwhile.
      while (this.#drawing || this.#timer) await (this.#drawing ?? Bun.sleep(5));
      this.#done = true;
      if (this.#failed) throw this.#failed;
      if (this.#last === null) return null;
      const got = JSON.parse(await this.#ask<string>("stop()")) as { codec: string; setup: string; pictures: [number, number, string][]; poster: string };
      const still = Math.min(STILL_MS, Date.now() - this.#last);
      const end = (this.#at + Math.max(END_MS, still)) * 1000;
      const video: Encoded = {
        codec: got.codec, ...this.#size, end,
        setup: Buffer.from(got.setup, "base64"),
        pictures: got.pictures.map(([key, at, data]) => ({ key: key === 1, at, data: Buffer.from(data, "base64") })),
      };
      return { mp4: mp4(video), poster: Buffer.from(got.poster, "base64"), ...this.#size, seconds: Math.max(1, Math.round(end / 1e6)) };
    } finally {
      this.#done = true;
      this.#close();
    }
  }
}
