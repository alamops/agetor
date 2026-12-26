// What is on the screen of a device, as its system says it for people who
// can't see it, and what the user points at in that
// (docs/architecture/devices.md#comments).

import type { BrowserPicked, BrowserRect, BrowserSpot } from "../../shared/browser.ts";

export interface Part {
  /** In a word or two: `button`. */
  kind: string;
  /** What the system calls that: `android.widget.Button`. */
  type: string;
  /** What it says. Never what somebody typed in it. */
  label: string;
  /** The name its developer gave it. */
  id: string;
  /** `disabled`, `selected`. */
  state: string[];
  /** What is in it was typed. */
  typed: boolean;
  /** In points, from the top left of the screen as it is held. */
  rect: BrowserRect;
  children: Part[];
}

export interface Parts {
  /** The app in front, as its system calls it: `com.acme.shop`. */
  app: string;
  all: Part[];
}

interface Point {
  x: number;
  y: number;
}

const NOTHING: Parts = { app: "", all: [] };

/** What is asked of a screen. */
interface Readable {
  readonly size: { width: number; height: number };
  parts(): Promise<Parts>;
}

const short = (text: string, max: number): string => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};
const isIn = ({ x, y }: Point, r: BrowserRect): boolean => x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;
const middle = (r: BrowserRect): Point => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
const isAround = (r: BrowserRect, inner: BrowserRect): boolean => r.x <= inner.x && r.y <= inner.y && r.x + r.width >= inner.x + inner.width && r.y + r.height >= inner.y + inner.height;
const boxOf = (r: BrowserRect): string => `Box: ${r.width}x${r.height} at ${r.x},${r.y}`;

/** All that is in one, from the top. */
function* within(parts: readonly Part[]): Generator<Part> {
  for (const p of parts) {
    yield p;
    yield* within(p.children);
  }
}

/** A row or a button is often only a frame around its words. */
const nameOf = (p: Part): string => p.label || (p.typed ? "" : short([...within(p.children)].filter((c) => c.label && !c.typed).slice(0, 4).map((c) => c.label).join(", "), 60));
const lastOf = (id: string): string => id.split("/").at(-1)!;

export function whatOf(p: Part): string {
  const name = nameOf(p);
  if (name) return `${p.kind} "${short(name, 60)}"`;
  return p.id ? `${p.kind} ${lastOf(p.id)}` : p.kind;
}

/** From the outside in, the part itself last. */
type Path = Part[];

/** The smallest one at a point. What comes later is drawn over what comes before. */
export function findPart(parts: readonly Part[], at: Point): Path | null {
  let best: Path | null = null;
  const area = (p: Part) => p.rect.width * p.rect.height;
  const look = (list: readonly Part[], path: Path): void => {
    for (const p of list) {
      const here = [...path, p];
      if (isIn(at, p.rect) && (!best || area(p) <= area(best.at(-1)!))) best = here;
      // One can stick out of what it is in.
      look(p.children, here);
    }
  };
  look(parts, []);
  return best;
}

export type Step = "out" | "in" | "next" | "previous";

/** What was read this long ago is read again. */
const OLD_MS = 2500;
/** A finger's tip, for a place where nothing is. */
const TIP = 44;

/** What the user points at on the screen of one device. */
export class PartPointer {
  readonly #screen: Readable;
  readonly #device: string;
  #reading: Promise<Parts> | null = null;
  #readAt = 0;
  #parts: Parts = NOTHING;
  #path: Path | null = null;
  /** The ones stepped out of, to step back into. */
  #inner: Part[] = [];

  constructor(screen: Readable, device: string) {
    this.#screen = screen;
    this.#device = device;
  }

  /** On Android that takes a second or two. */
  #readAgain(): Promise<Parts> {
    this.#reading ??= this.#screen.parts().then((parts) => {
      this.#readAt = Date.now();
      return (this.#parts = parts);
    }).finally(() => (this.#reading = null));
    return this.#reading;
  }

  #now(): Promise<Parts> {
    return Date.now() - this.#readAt > OLD_MS ? this.#readAgain() : Promise.resolve(this.#parts);
  }

  /** It was scrolled, or is another one: what was read counts no more. */
  forget(): void {
    this.#readAt = 0;
    this.#parts = NOTHING;
    this.#path = null;
  }

  #pointed(): BrowserSpot | null {
    const p = this.#path?.at(-1);
    return p ? { rect: p.rect, what: whatOf(p) } : null;
  }

  /** While the pointer moves, what was read last will do. */
  async point(x: number, y: number): Promise<BrowserSpot | null> {
    const read = this.#now();
    if (this.#parts === NOTHING) await read;
    else read.catch(() => {});
    return this.#to({ x, y });
  }

  #to(at: Point): BrowserSpot | null {
    const next = findPart(this.#parts.all, at);
    if (next?.at(-1) !== this.#path?.at(-1)) this.#inner = [];
    this.#path = next;
    return this.#pointed();
  }

  async step(to: Step): Promise<BrowserSpot | null> {
    const path = this.#path;
    if (!path) return null;
    const p = path.at(-1)!;
    const beside = path.at(-2)?.children ?? this.#parts.all;
    if (to === "out" && path.length > 1) {
      this.#inner.push(p);
      this.#path = path.slice(0, -1);
    } else if (to === "in") {
      const next = this.#inner.pop() ?? p.children[0];
      if (next) this.#path = [...path, next];
    } else if (to !== "out") {
      const next = beside[beside.indexOf(p) + (to === "next" ? 1 : -1)];
      if (next) {
        this.#path = [...path.slice(0, -1), next];
        this.#inner = [];
      }
    }
    return this.#pointed();
  }

  /** What is there, or in this area, or else what was last pointed at. A comment is never refused: an app can keep what it shows to itself. */
  async pick(on: Point | BrowserRect | null): Promise<BrowserPicked | null> {
    if (on) {
      await this.#now().catch(() => this.forget());
      if (!("width" in on)) this.#to(on);
    }
    const { width, height } = this.#screen.size;
    const { app, all } = this.#parts;
    const told = (rect: BrowserRect, what: string, lines: string[]): BrowserPicked => ({
      rect,
      spot: { url: "", title: "", width, height, what, lines, device: this.#device, app },
      picture: null,
      hide: [...within(all)].filter((p) => p.typed).map((p) => p.rect),
    });
    if (on && "width" in on) {
      const shows = [...within(all)].filter((p) => (p.label || p.id) && isIn(middle(p.rect), on)).slice(0, 12).map(whatOf);
      const around = [...within(all)].filter((p) => isAround(p.rect, on)).at(-1);
      const path = around && findPath(all, around);
      return told(on, "an area", [boxOf(on), ...(shows.length ? [`Shows: ${shows.join(", ")}`] : []), ...(path ? [`In: ${pathText(path)}`] : [])]);
    }
    const p = this.#path?.at(-1);
    if (!p) {
      if (!on) return null;
      const rect = { x: Math.max(0, on.x - TIP / 2), y: Math.max(0, on.y - TIP / 2), width: TIP, height: TIP };
      return told(rect, "a place on the screen", [boxOf(rect)]);
    }
    const what = whatOf(p);
    const name = nameOf(p);
    return told(p.rect, what, [
      ...(name && !what.includes(`"${name}"`) ? [`Text: ${short(name, 500)}`] : []),
      ...(p.id ? [`Name in the code: ${p.id}`] : []),
      `Kind: ${p.type}`,
      ...(p.state.length ? [`State: ${p.state.join(", ")}`] : []),
      ...(this.#path!.length > 1 ? [`In: ${pathText(this.#path!.slice(0, -1))}`] : []),
      boxOf(p.rect),
    ]);
  }
}

const pathText = (path: Path): string => path.filter((p, i) => p.label || p.id || i === path.length - 1).slice(-5).map((p) => (p.label ? whatOf(p) : p.id ? `${p.kind} ${lastOf(p.id)}` : p.kind)).join(" > ");

function findPath(parts: readonly Part[], wanted: Part): Path | null {
  for (const p of parts) {
    if (p === wanted) return [p];
    const deeper = findPath(p.children, wanted);
    if (deeper) return [p, ...deeper];
  }
  return null;
}

/** Without those nobody sees. What is in them counts for the one around. */
export function onlySeen(parts: Part[], size: { width: number; height: number }): Part[] {
  return parts.flatMap((p) => {
    const children = onlySeen(p.children, size);
    const { x, y, width, height } = p.rect;
    const isSeen = width > 0 && height > 0 && x < size.width && y < size.height && x + width > 0 && y + height > 0;
    return isSeen ? [{ ...p, children }] : children;
  });
}

// ── Android ─────────────────────────────────────────────────────────────────

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decoded = (text: string): string =>
  text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex?: string, number?: string, name?: string) => (name ? ENTITIES[name] ?? all : String.fromCodePoint(Math.min(0x10ffff, hex ? Number.parseInt(hex, 16) : Number(number)))));

const ANDROID_KINDS: [RegExp, string][] = [
  [/ImageButton$|Button$/, "button"], [/EditText$|AutoCompleteTextView$/, "field"], [/Switch|ToggleButton$/, "switch"], [/CheckBox$/, "checkbox"], [/RadioButton$/, "radio button"], [/TextView$/, "text"],
  [/ImageView$|\.Image$/, "image"], [/SeekBar$/, "slider"], [/ProgressBar$/, "progress bar"], [/Spinner$/, "dropdown"], [/RecyclerView$|ListView$|GridView$/, "list"], [/ScrollView$|ViewPager/, "scrolling area"], [/WebView$/, "web page"],
];

/** From what `uiautomator dump` wrote. `scale`: how many of its pixels are one point. */
export function androidParts(xml: string, scale: number, size: { width: number; height: number }): Parts {
  const top: Part[] = [];
  const open: Part[][] = [top];
  let app = "";
  for (const [tag, , attributes, closed] of xml.matchAll(/<(\/?)node\b((?:\s+[\w:-]+="[^"]*")*)\s*(\/?)>/g)) {
    if (tag.startsWith("</")) {
      if (open.length > 1) open.pop();
      continue;
    }
    const a = Object.fromEntries([...attributes!.matchAll(/([\w:-]+)="([^"]*)"/g)].map(([, name, value]) => [name, decoded(value!)])) as Record<string, string | undefined>;
    const type = a.class ?? "";
    const typed = /EditText$|AutoCompleteTextView$/.test(type) || a.password === "true";
    const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] = (a.bounds?.match(/-?\d+/g) ?? []).map((n) => Math.round(Number(n) / scale));
    // An app that draws itself has only views, and says of a button that it can be pressed.
    const kind = ANDROID_KINDS.find(([is]) => is.test(type))?.[1] ?? (a.clickable === "true" ? "button" : "view");
    const part: Part = {
      kind, type, typed, id: a["resource-id"] ?? "",
      label: short(a["content-desc"] || (typed ? a.hint : a.text) || "", 500),
      state: [...(a.enabled === "false" ? ["disabled"] : []), ...(a.checked === "true" ? ["checked"] : []), ...(a.selected === "true" ? ["selected"] : [])],
      rect: { x: x1, y: y1, width: x2 - x1, height: y2 - y1 },
      children: [],
    };
    // The status bar and the keyboard are windows of their own.
    if (open.length === 1 && a.package && !/^com\.android\.systemui$|inputmethod/.test(a.package)) app ||= a.package;
    open.at(-1)!.push(part);
    if (!closed) open.push(part.children);
  }
  return { app, all: onlySeen(top, size) };
}

// ── iOS ─────────────────────────────────────────────────────────────────────

const IOS_KINDS: Record<string, string> = { StaticText: "text", CheckBox: "switch", Image: "image", Heading: "heading", Link: "link", Slider: "slider", Application: "app", Group: "group", Button: "button", Table: "list", Cell: "row", PopUpButton: "dropdown", TabGroup: "tab bar", Toolbar: "toolbar" };
const IOS_TYPED = /^(Secure)?Text(Field|Area)$|^SearchField$|^ComboBox$/;

interface IosElement {
  AXLabel?: string | null;
  AXValue?: string | null;
  AXUniqueId?: string | null;
  type?: string;
  enabled?: boolean;
  frame?: Partial<BrowserRect>;
  children?: IosElement[];
}

/** From serve-sim, which asks the simulator as VoiceOver would. `turned`: where a point of the upright glass is on the screen as it is held. */
export function iosParts(got: unknown, app: string, size: { width: number; height: number }, turned: (rect: BrowserRect) => BrowserRect = (r) => r): Parts {
  const top = Array.isArray(got) ? (got as IosElement[]) : [];
  const front = top.find((e) => e.type === "Application")?.frame;
  // An app counts from the top left of itself, and not every app turns with the device.
  const isAcross = (s: { width?: number; height?: number }) => (s.width ?? 0) > (s.height ?? 0);
  const turns = !front?.width || isAcross(front) === isAcross(size);
  // One that lies across on a device that stands: on which side is not said.
  if (!turns && isAcross(front)) return { app, all: [] };
  const read = (e: IosElement): Part => {
    const type = e.type ?? "";
    const typed = IOS_TYPED.test(type);
    const isSwitch = type === "CheckBox";
    const { x = 0, y = 0, width = 0, height = 0 } = e.frame ?? {};
    const at = { x, y, width, height };
    const rect = turns ? at : turned(at);
    return {
      kind: typed ? "field" : IOS_KINDS[type] ?? (type.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase() || "view"), type, typed, id: e.AXUniqueId ?? "",
      label: short(e.AXLabel || (typed || isSwitch ? "" : e.AXValue) || "", 500),
      state: [...(e.enabled === false ? ["disabled"] : []), ...(isSwitch && e.AXValue === "1" ? ["on"] : [])],
      rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      children: (e.children ?? []).map(read),
    };
  };
  return { app, all: onlySeen(top.map(read), size) };
}
