// Finding and describing what the user points at (docs/architecture/browser.md#comments).
// It runs in the world beside the page (`PAGE_WORLD`), and only once the user comments.

import type { BrowserRect } from "../../shared/browser.ts";

export interface Pointed {
  rect: BrowserRect;
  what: string;
}

export interface Described extends Pointed {
  lines: string[];
}

interface Pointer {
  at(x: number, y: number): Pointed | null;
  step(to: "out" | "in" | "next" | "previous"): Pointed | null;
  /** What is there, or else what was last pointed at. */
  describe(x?: number, y?: number): Described | null;
  area(rect: BrowserRect): Described;
  element(): Element | null;
  /** The same of an element an agent named, and what finds it again. What the user points at stays. */
  tell(e: Element): Described & { selector: string };
  /** Where these are now; null for one that isn't there or can't be seen. */
  rects(selectors: string[]): (BrowserRect | null)[];
  /** A line around it, for a picture. */
  frame(rect: BrowserRect | null): void;
  /** Hide what is typed in fields, for a picture. */
  hide(on: boolean): void;
}

/** Serialized into the page, so it can use nothing from around it. */
function makePointer(): void {
  const g = globalThis as unknown as { pointer?: Pointer };
  if (g.pointer) return;
  const TYPED = 'input:not([type="button"], [type="submit"], [type="reset"], [type="checkbox"], [type="radio"], [type="range"], [type="color"], [type="file"], [type="image"]), textarea, [contenteditable]:not([contenteditable="false"])';
  const NAMES: Record<string, string> = {
    a: "link", img: "image", svg: "icon", p: "text", span: "text", ul: "list", ol: "list", li: "list item", nav: "navigation", h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading",
    input: "field", textarea: "field", select: "dropdown", table: "table", tr: "table row", td: "table cell", th: "table cell", video: "video", iframe: "embedded page", canvas: "drawing",
  };
  const isElement = (n: Node | null | undefined): n is Element => n?.nodeType === 1;
  const short = (s: string, max: number) => {
    const one = s.replace(/\s+/g, " ").trim();
    return one.length > max ? `${one.slice(0, max - 1)}…` : one;
  };

  /** Between the parts of a selector that goes into a shadow root or a frame. */
  const THROUGH = " >>> ";
  let framed: HTMLElement | null = null;
  let el: Element | null = null;
  /** The ones stepped out of, to step back into. */
  let inner: Element[] = [];

  const frameOf = (e: Element): Element | null => {
    try {
      return e.ownerDocument.defaultView?.frameElement ?? null;
    } catch {
      return null;
    }
  };
  const insideOf = (e: Element): Document | null => {
    try {
      return e.tagName === "IFRAME" || e.tagName === "FRAME" ? (e as HTMLIFrameElement).contentDocument : null;
    } catch {
      return null;
    }
  };
  /** On the whole page, for one in a frame too. */
  const rectOf = (e: Element): BrowserRect => {
    const r = e.getBoundingClientRect();
    let { x, y } = r;
    for (let f = frameOf(e); f; f = frameOf(f)) {
      const at = f.getBoundingClientRect();
      x += at.x + f.clientLeft;
      y += at.y + f.clientTop;
    }
    return { x: Math.round(x), y: Math.round(y), width: Math.round(r.width), height: Math.round(r.height) };
  };
  const find = (x: number, y: number): Element | null => {
    let root: Document | ShadowRoot = document;
    let at: Element | null = null;
    let [dx, dy] = [0, 0];
    for (;;) {
      const next: Element | null = root.elementFromPoint(x - dx, y - dy);
      if (!next || next === at) return at;
      at = next;
      const page = insideOf(next);
      if (page) {
        const r = next.getBoundingClientRect();
        dx += r.x + next.clientLeft;
        dy += r.y + next.clientTop;
        root = page;
      } else if (next.shadowRoot) root = next.shadowRoot;
      else return at;
    }
  };
  const parentOf = (e: Element): Element | null => {
    if (e.parentElement) return e.parentElement;
    const root = e.getRootNode();
    return "host" in root ? (root as ShadowRoot).host : frameOf(e);
  };
  const seen = (e: Element): boolean => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const childrenOf = (e: Element): Element[] => {
    const page = insideOf(e);
    if (page) return page.body ? [page.body] : [];
    // One without a size can still hold others that have one.
    return [...(e.shadowRoot?.children ?? []), ...e.children].filter((c) => seen(c) || c.childElementCount > 0);
  };

  const isTyped = (e: Element): boolean => e.matches(TYPED) || (e as HTMLElement).isContentEditable;
  /** Without what is typed in the fields in it. */
  const textOf = (e: Element): string => {
    if (isTyped(e)) return "";
    if (!e.querySelector("[contenteditable]")) return (e as HTMLElement).innerText ?? e.textContent ?? "";
    let out = "";
    for (const n of e.childNodes) out += n.nodeType === 3 ? n.nodeValue : isElement(n) ? ` ${textOf(n)} ` : "";
    return out;
  };
  const nameOf = (e: Element): string => {
    const label = e.getAttribute("aria-label") || e.getAttribute("alt") || ("labels" in e && (e.labels as NodeListOf<HTMLElement> | null)?.[0]?.innerText) || e.getAttribute("placeholder") || e.getAttribute("title");
    if (label) return short(label, 60);
    if (/^input$/i.test(e.tagName) && !isTyped(e)) return short((e as HTMLInputElement).value, 60);
    // A block is not named after all that is in it.
    if (e.childElementCount > 0 && !/^(a|button|h[1-6]|p|span|label|li|td|th|summary)$/.test(e.localName)) return "";
    const text = textOf(e).trim();
    return text.length <= 120 ? short(text, 60) : "";
  };
  const place = (e: Element): string => {
    const classes = [...e.classList].slice(0, 3).map((c) => `.${c}`).join("");
    return `${e.localName}${e.id ? `#${e.id}` : classes}`;
  };
  const whatOf = (e: Element): string => {
    const role = e.getAttribute("role");
    const name = nameOf(e);
    const kind = role || NAMES[e.localName];
    return name ? `${kind || e.localName} "${name}"` : `${kind ? `${kind} ` : ""}${place(e)}`;
  };
  const pointed = (): Pointed | null => (el?.isConnected ? { rect: rectOf(el), what: whatOf(el) } : null);

  const pathOf = (e: Element): string => {
    const out: string[] = [];
    for (let at: Element | null = e; at && out.length < 6 && at.localName !== "html"; at = parentOf(at)) {
      const same = at.parentElement && !at.id ? [...at.parentElement.children].filter((c) => c.localName === at!.localName) : [];
      out.unshift(place(at) + (same.length > 1 ? `:nth-of-type(${same.indexOf(at) + 1})` : ""));
    }
    return out.join(" > ");
  };
  /** Through the shadow roots and frames it is in. */
  const selectorOf = (e: Element): string => {
    const root = e.getRootNode() as Document | ShadowRoot;
    const path: string[] = [];
    for (let at: Element | null = e; at; at = at.parentElement) {
      const id = at.id && `#${CSS.escape(at.id)}`;
      if (id && root.querySelectorAll(id).length === 1) {
        path.unshift(id);
        break;
      }
      path.unshift(at.parentElement ? `${CSS.escape(at.localName)}:nth-child(${[...at.parentElement.children].indexOf(at) + 1})` : at.localName);
    }
    const holder = "host" in root ? root.host : frameOf(e);
    return `${holder ? `${selectorOf(holder)}${THROUGH}` : ""}${path.join(" > ")}`;
  };
  const stylesOf = (e: Element): string => {
    const s = getComputedStyle(e);
    const NOTHING = /^(0px|0px 0px|none|normal|auto|static|visible|rgba\(0, 0, 0, 0\)|0px none .*)$/;
    const all: [string, string][] = [
      ["color", s.color], ["background", s.backgroundColor], ["font", `${s.fontWeight} ${s.fontSize}/${s.lineHeight} ${s.fontFamily.split(",")[0]}`], ["padding", s.padding], ["margin", s.margin],
      ["border", s.border], ["border-radius", s.borderRadius], ["box-shadow", s.boxShadow], ["display", s.display], ["position", s.position], ["gap", s.gap], ["opacity", s.opacity === "1" ? "none" : s.opacity],
    ];
    return all.filter(([, v]) => v && !NOTHING.test(v)).map(([k, v]) => `${k}: ${short(v, 120)}`).join("; ");
  };
  const attributesOf = (e: Element): string =>
    ["type", "name", "placeholder", "href", "src", "role", "data-testid", "data-test", "disabled", "aria-expanded", "aria-checked"].filter((a) => e.hasAttribute(a) && !(a === "src" && e.getAttribute(a)!.startsWith("data:"))).map((a) => `${a}="${short(e.getAttribute(a)!, 200)}"`).join(" ");
  const boxOf = (r: BrowserRect) => `Box: ${r.width}x${r.height} at ${r.x},${r.y}`;

  const TYPED_AWAY = `:is(${TYPED}):not(:placeholder-shown), [contenteditable]:not([contenteditable="false"]) * { -webkit-text-fill-color: transparent !important; text-shadow: none !important; caret-color: transparent !important }`;
  let hidden: [Document | ShadowRoot, CSSStyleSheet][] = [];
  const hideIn = (root: Document | ShadowRoot): void => {
    const view = (root.nodeType === 9 ? (root as Document) : root.ownerDocument!).defaultView as (Window & typeof globalThis) | null;
    if (!view) return;
    const sheet = new view.CSSStyleSheet();
    sheet.replaceSync(TYPED_AWAY);
    root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
    hidden.push([root, sheet]);
    for (const e of root.querySelectorAll("*")) {
      if (e.shadowRoot) hideIn(e.shadowRoot);
      const page = insideOf(e);
      if (page) hideIn(page);
    }
  };

  g.pointer = {
    at(x, y) {
      const next = find(x, y);
      if (next !== el) inner = [];
      el = next;
      return pointed();
    },
    step(to) {
      if (!el?.isConnected) return null;
      if (to === "out") {
        const next = parentOf(el);
        if (next && next.localName !== "html") {
          inner.push(el);
          el = next;
        }
      } else if (to === "in") {
        el = inner.pop() ?? childrenOf(el)[0] ?? el;
      } else {
        const all = el.parentElement ? childrenOf(el.parentElement) : [el];
        const next = all[all.indexOf(el) + (to === "next" ? 1 : -1)];
        if (next) {
          el = next;
          inner = [];
        }
      }
      return pointed();
    },
    describe(x, y) {
      const p = x === undefined || y === undefined ? pointed() : this.at(x, y);
      if (!p || !el) return null;
      const text = short(textOf(el), 500);
      const attributes = attributesOf(el);
      return {
        ...p,
        lines: [
          ...(text && !p.what.includes(`"${text}"`) ? [`Text: ${text}`] : []), `In: ${pathOf(el)}`, ...(attributes ? [`Attributes: ${attributes}`] : []), boxOf(p.rect), `Styles: ${stylesOf(el)}`,
        ],
      };
    },
    area(rect) {
      const middle = (r: BrowserRect) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
      const holds = (r: BrowserRect) => {
        const { x, y } = middle(r);
        return r.width > 0 && r.height > 0 && x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;
      };
      // The smallest one around all of it.
      const { x, y } = middle(rect);
      el = find(x, y);
      const around = (r: BrowserRect) => r.x <= rect.x && r.y <= rect.y && r.x + r.width >= rect.x + rect.width && r.y + r.height >= rect.y + rect.height;
      for (let up = el; up && !around(rectOf(up)); up = parentOf(up)) el = parentOf(up) ?? el;
      const found: string[] = [];
      const look = (e: Element): void => {
        for (const c of childrenOf(e)) {
          if (found.length >= 12) return;
          // What holds others is named by them.
          const own = !childrenOf(c).length || /^(a|button|select|h[1-6]|p|li|td|th|label)$/.test(c.localName);
          if (!own) look(c);
          else if (holds(rectOf(c)) && !/^(script|style|template|option)$/.test(c.localName)) found.push(whatOf(c));
        }
      };
      if (el) look(el);
      return { rect, what: "an area", lines: [boxOf(rect), ...(found.length ? [`Shows: ${found.join(", ")}`] : []), ...(el ? [`In: ${pathOf(el)}`] : [])] };
    },
    element: () => el,
    tell(e) {
      const [was, wasInner] = [el, inner];
      el = e;
      const got = this.describe()!;
      [el, inner] = [was, wasInner];
      return { ...got, selector: selectorOf(e) };
    },
    rects: (selectors) =>
      selectors.map((s) => {
        let at: Element | null = null;
        for (const part of s.split(THROUGH)) {
          const root: Document | ShadowRoot | null = at ? (insideOf(at) ?? at.shadowRoot) : document;
          at = root?.querySelector(part) ?? null;
          if (!at) return null;
        }
        return at && seen(at) ? rectOf(at) : null;
      }),
    frame(rect) {
      framed?.remove();
      framed = null;
      if (!rect) return;
      framed = document.createElement("div");
      // The one color a page has least often, in both themes.
      framed.style.cssText = `all: initial !important; position: fixed !important; z-index: 2147483647 !important; pointer-events: none !important; box-sizing: border-box !important; border: 2px solid #f0f !important; left: ${rect.x - 4}px !important; top: ${rect.y - 4}px !important; width: ${rect.width + 8}px !important; height: ${rect.height + 8}px !important`;
      document.documentElement.append(framed);
    },
    hide(on) {
      for (const [root, sheet] of hidden) root.adoptedStyleSheets = root.adoptedStyleSheets.filter((s) => s !== sheet);
      hidden = [];
      if (on) hideIn(document);
    },
  };
}

export const MAKE_POINTER = `(${makePointer.toString()})()`;

/** Which components of the app drew it, the nearest first, when the app runs in development mode. In the page's own world: `this` is the element. */
function componentsOf(this: Element): string[] {
  const out: string[] = [];
  const add = (name: unknown, file: unknown, line?: unknown) => {
    if (typeof name !== "string" || !name || out.length >= 4) return;
    const where = typeof file === "string" ? file.split(/[?#]/)[0]!.split(/[\\/]/).slice(-3).join("/") : "";
    const one = where ? `${name} (${where}${typeof line === "number" ? `:${line}` : ""})` : name;
    if (!out.includes(one)) out.push(one);
  };
  type Fiber = { type?: unknown; return?: Fiber; _debugSource?: { fileName?: string; lineNumber?: number }; _debugOwner?: unknown };
  type Vue = { type?: { __name?: string; name?: string; __file?: string }; parent?: Vue };
  for (let el: Element | null = this; el; el = el.parentElement) {
    const all = el as unknown as Record<string, unknown>;
    const svelte = all.__svelte_meta as { loc?: { file?: string; line?: number } } | undefined;
    if (svelte?.loc?.file) add(svelte.loc.file.split("/").pop()!.replace(/\.svelte$/, ""), svelte.loc.file, svelte.loc.line);
    const react = Object.keys(all).find((k) => k.startsWith("__reactFiber$"));
    if (react) {
      for (let f = all[react] as Fiber | undefined; f; f = f.return) {
        // Built for production, a component has lost its name.
        if (!("_debugOwner" in f)) return out;
        const t = f.type as { displayName?: string; name?: string; render?: { name?: string }; type?: { name?: string } } | string | null | undefined;
        if (t && typeof t !== "string") add(t.displayName || t.name || t.render?.name || t.type?.name, f._debugSource?.fileName, f._debugSource?.lineNumber);
      }
      return out;
    }
    const vue = all.__vueParentComponent as Vue | undefined;
    if (vue) {
      for (let v: Vue | undefined = vue; v; v = v.parent) add(v.type?.__name || v.type?.name, v.type?.__file);
      return out;
    }
  }
  return out;
}

export const COMPONENTS_OF = componentsOf.toString();
