// Pointing at a page in the browser and picturing what was pointed at
// (docs/architecture/browser.md#comments).

import { api } from "@/lib/api";
import type { BrowserPicked, BrowserRect } from "../../shared/browser.ts";

interface Point {
  x: number;
  y: number;
}

/** A press that moved less than this is a click, not a box around an area. */
const DRAG_FROM = 6;

/** The box between two corners, or null for what is only a click. */
export function areaBetween(a: Point, b: Point): BrowserRect | null {
  const area = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
  return area.width < DRAG_FROM && area.height < DRAG_FROM ? null : area;
}

const STEPS: Record<string, "out" | "in" | "next" | "previous"> = { ArrowUp: "out", ArrowDown: "in", ArrowRight: "next", ArrowLeft: "previous" };
export const stepOf = (e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">) => (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey ? undefined : STEPS[e.key]);

/** Its picture with a line around it, as a file the agent can open. */
export async function savePicture({ rect, spot, picture, hide }: BrowserPicked, still?: ImageBitmap | null): Promise<string | null> {
  // The screen of a device is small enough to be shown whole.
  if (still) return saveMarked(still, rect, { x: 0, y: 0, width: spot.width, height: spot.height }, hide);
  if (!picture) return null;
  const bytes = Uint8Array.from(atob(picture.png), (c) => c.charCodeAt(0));
  return saveMarked(await createImageBitmap(new Blob([bytes], { type: "image/png" })), rect, picture.shows);
}

/** `rect` and `shows`, the part of the page that is in the picture, are in the page's own pixels. */
export async function saveMarked(image: ImageBitmap, rect: BrowserRect | null, shows: BrowserRect, hide: BrowserRect[] = []): Promise<string | null> {
  const canvas = document.createElement("canvas");
  Object.assign(canvas, { width: image.width, height: image.height });
  const c = canvas.getContext("2d")!;
  c.drawImage(image, 0, 0);
  image.close();
  const scale = canvas.width / shows.width;
  c.scale(scale, scale);
  // What somebody typed is nobody's business.
  c.fillStyle = "#888";
  for (const r of hide) c.fillRect(r.x - shows.x, r.y - shows.y, r.width, r.height);
  if (rect) {
    // The one color a page has least often, in both themes.
    c.lineWidth = 2;
    c.strokeStyle = "#f0f";
    c.strokeRect(rect.x - shows.x - 2, rect.y - shows.y - 2, rect.width + 4, rect.height + 4);
  }
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  return blob && (await api.uploadAttachment(blob, "page-comment.png")).path;
}
