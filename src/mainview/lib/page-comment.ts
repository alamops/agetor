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
export async function savePicture({ rect, picture }: BrowserPicked): Promise<string | null> {
  if (!picture) return null;
  const bytes = Uint8Array.from(atob(picture.png), (c) => c.charCodeAt(0));
  const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  const canvas = document.createElement("canvas");
  Object.assign(canvas, { width: image.width, height: image.height });
  const c = canvas.getContext("2d")!;
  c.drawImage(image, 0, 0);
  image.close();
  // The one color a page has least often, in both themes.
  const scale = canvas.width / picture.shows.width;
  c.scale(scale, scale);
  c.lineWidth = 2;
  c.strokeStyle = "#f0f";
  c.strokeRect(rect.x - picture.shows.x - 2, rect.y - picture.shows.y - 2, rect.width + 4, rect.height + 4);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  return blob && (await api.uploadAttachment(blob, "page-comment.png")).path;
}
