// Makes the pictures of a tab small enough for the way to a phone, in an
// empty page of a Chrome (docs/architecture/live-view.md#pictures).

import type { Chrome } from "../../browser/chrome.ts";

/** What of a picture is new, and where in it that is. */
export interface Part {
  /** Of the whole picture, upright. */
  across: number;
  down: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** It is to be sent again when the picture stands still. */
  rough: boolean;
  webp: Uint8Array;
}

/** A change of more than this much of the picture is something that moves, or a new page. */
const LARGE = 0.2;
/** A small one that is redrawn all over, such as text that scrolls in a box, is worth its whole size. */
const QUALITY = { sharp: 0.82, rough: 0.55 };
/** How much smaller a rough part is made. */
const ROUGH_SCALE = 0.5;

/** Runs in the page. It keeps what the phone has, and which part of that is rough. */
const PAGE = `(() => {
  let canvas, ctx, had = null, rough = null, W = 0, H = 0;
  const join = (a, b) => {
    if (!a || !b) return a ?? b;
    const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
    return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
  };
  const changed = (now) => {
    let top = 0, bottom = H - 1, left = W, right = -1;
    const row = (y) => { for (let i = y * W, end = i + W; i < end; i++) if (now[i] !== had[i]) return true; return false; };
    while (top < H && !row(top)) top++;
    if (top === H) return null;
    while (!row(bottom)) bottom--;
    for (let y = top; y <= bottom; y++) {
      const at = y * W;
      for (let x = 0; x < left; x++) if (now[at + x] !== had[at + x]) { left = x; break; }
      for (let x = W - 1; x > right; x--) if (now[at + x] !== had[at + x]) { right = x; break; }
    }
    return { x: left, y: top, w: right - left + 1, h: bottom - top + 1 };
  };
  const text = (blob) => new Promise((yes, no) => {
    const r = new FileReader();
    r.onload = () => yes(r.result.slice(r.result.indexOf(",") + 1));
    r.onerror = () => no(r.error);
    r.readAsDataURL(blob);
  });
  return async (picture, turn, maxWidth, maxHeight, anew, still) => {
    if (picture !== null) {
      const image = await createImageBitmap(await (await fetch("data:;base64," + picture)).blob());
      const [w, h] = turn % 2 ? [image.height, image.width] : [image.width, image.height];
      const by = Math.min(1, maxWidth / w, maxHeight / h);
      const [nw, nh] = [Math.max(1, Math.round(w * by)), Math.max(1, Math.round(h * by))];
      if (nw !== W || nh !== H) {
        [W, H, had] = [nw, nh, null];
        canvas = new OffscreenCanvas(W, H);
        ctx = canvas.getContext("2d", { willReadFrequently: true, alpha: false });
      }
      ctx.setTransform(1, 0, 0, 1, W / 2, H / 2);
      ctx.rotate(turn * Math.PI / 2);
      const [dw, dh] = turn % 2 ? [H, W] : [W, H];
      ctx.drawImage(image, -dw / 2, -dh / 2, dw, dh);
      image.close();
    }
    if (!ctx) return null;
    if (anew) had = rough = null;
    let part = null;
    if (picture !== null || !had) {
      const now = new Uint32Array(ctx.getImageData(0, 0, W, H).data.buffer);
      part = had ? changed(now) : { x: 0, y: 0, w: W, h: H };
      had = now;
    }
    const coarse = part !== null && part.w * part.h > W * H * ${LARGE};
    if (coarse) rough = join(rough, part);
    else if (still) [part, rough] = [join(part, rough), null];
    if (!part) return null;
    const by = coarse ? ${ROUGH_SCALE} : 1;
    const out = new OffscreenCanvas(Math.max(1, Math.round(part.w * by)), Math.max(1, Math.round(part.h * by)));
    const to = out.getContext("2d", { alpha: false });
    to.imageSmoothingQuality = "high";
    to.drawImage(canvas, part.x, part.y, part.w, part.h, 0, 0, out.width, out.height);
    const blob = await out.convertToBlob({ type: "image/webp", quality: coarse ? ${QUALITY.rough} : ${QUALITY.sharp} });
    return { across: W, down: H, x: part.x, y: part.y, width: part.w, height: part.h, rough: coarse, webp: await text(blob) };
  };
})()`;

export class Shrinker {
  readonly #chrome: Pick<Chrome, "send">;
  readonly #targetId: string;
  readonly #sessionId: string;
  readonly #function: string;

  private constructor(chrome: Pick<Chrome, "send">, targetId: string, sessionId: string, fn: string) {
    this.#chrome = chrome;
    this.#targetId = targetId;
    this.#sessionId = sessionId;
    this.#function = fn;
  }

  static async start(chrome: Pick<Chrome, "open" | "send">): Promise<Shrinker> {
    const { targetId, sessionId } = await chrome.open();
    try {
      const { result } = await chrome.send<{ result: { objectId?: string } }>("Runtime.evaluate", { expression: PAGE }, sessionId);
      if (!result.objectId) throw new Error("the page that makes the pictures small did not start");
      return new Shrinker(chrome, targetId, sessionId, result.objectId);
    } catch (e) {
      void chrome.send("Target.closeTarget", { targetId }).catch(() => {});
      throw e;
    }
  }

  /**
   * What a picture has that the last one had not, or null for nothing. Without a picture it is the last one again. `anew`: the phone has
   * nothing of it. `still`: nothing large changed for a while, so what is rough is due.
   */
  async shrink(picture: { image: Uint8Array; turn: number } | null, max: { width: number; height: number }, how: { anew: boolean; still: boolean }): Promise<Part | null> {
    const args = [picture && Buffer.from(picture.image).toString("base64"), picture?.turn ?? 0, max.width, max.height, how.anew, how.still];
    const { result, exceptionDetails: e } = await this.#chrome.send<{ result: { value?: Omit<Part, "webp"> & { webp: string } }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
      "Runtime.callFunctionOn",
      { functionDeclaration: "function (...args) { return this(...args); }", objectId: this.#function, arguments: args.map((value) => ({ value })), awaitPromise: true, returnByValue: true },
      this.#sessionId,
    );
    if (e) throw new Error(e.exception?.description?.split("\n")[0] ?? e.text);
    return result.value ? { ...result.value, webp: Buffer.from(result.value.webp, "base64") } : null;
  }

  close(): void {
    void this.#chrome.send("Target.closeTarget", { targetId: this.#targetId }).catch(() => {});
  }
}
