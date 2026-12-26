// What an agent does on a page, one step after the other, the way a person
// would: with the mouse and the keyboard, on what can be seen and reached
// (docs/architecture/browser.md#agents).

import type { BrowserMouseButton } from "../../shared/browser.ts";
import { BROWSER_MODIFIER } from "../../shared/browser.ts";
import { AskedMeanwhile, type LivePage } from "./page.ts";

export type Step =
  | { do: "click"; on: string; button?: "left" | "right"; times?: number; keys?: string }
  | { do: "hover"; on: string }
  | { do: "type"; on?: string; text: string; add?: boolean }
  | { do: "press"; key: string; on?: string }
  | { do: "choose"; on: string; option: string | string[] }
  | { do: "drag"; on: string; to: string }
  | { do: "scroll"; on?: string; by?: number }
  | { do: "files"; on?: string; paths: string[] }
  | { do: "answer"; accept: boolean; text?: string }
  | { do: "wait"; text?: string; gone?: string; ms?: number }
  | { do: "back" | "forward" | "reload" };

/** Said to the agent as it is. */
export class StepError extends Error {}

const WAIT_MS = 10_000;
export const MAX_WAIT_MS = 30_000;

/** Keys with a name: what the page calls them, and their old number. */
const KEYS: Record<string, [code: string, number: number, text?: string]> = {
  Enter: ["Enter", 13, "\r"], Tab: ["Tab", 9], Escape: ["Escape", 27], Backspace: ["Backspace", 8], Delete: ["Delete", 46], Space: ["Space", 32, " "],
  ArrowLeft: ["ArrowLeft", 37], ArrowUp: ["ArrowUp", 38], ArrowRight: ["ArrowRight", 39], ArrowDown: ["ArrowDown", 40],
  Home: ["Home", 36], End: ["End", 35], PageUp: ["PageUp", 33], PageDown: ["PageDown", 34],
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, [`F${i + 1}`, 112 + i]])),
};
const HELD: Record<string, number> = { shift: BROWSER_MODIFIER.shift, control: BROWSER_MODIFIER.ctrl, ctrl: BROWSER_MODIFIER.ctrl, alt: BROWSER_MODIFIER.alt, option: BROWSER_MODIFIER.alt, meta: BROWSER_MODIFIER.meta, cmd: BROWSER_MODIFIER.meta, command: BROWSER_MODIFIER.meta };

/** "Enter", "a", "Control+Shift+K". Null when there is no such key. */
export function parseChord(chord: string): { key: string; code: string; keyCode: number; text: string; modifiers: number } | null {
  // The plus itself can be the key.
  const parts = chord === "+" ? ["+"] : chord.endsWith("++") ? [...chord.slice(0, -2).split("+"), "+"] : chord.split("+");
  const last = parts.pop()!;
  let modifiers = 0;
  for (const p of parts) {
    const bit = HELD[p.trim().toLowerCase()];
    if (!bit) return null;
    modifiers |= bit;
  }
  // Something is meant by the key together with these, not a letter.
  const command = (modifiers & ~BROWSER_MODIFIER.shift) !== 0;
  const named = Object.entries(KEYS).find(([name]) => name.toLowerCase() === last.trim().toLowerCase());
  if (named) {
    const [name, [code, keyCode, text]] = named;
    return { key: name === "Space" ? " " : name, code, keyCode, text: command ? "" : text ?? "", modifiers };
  }
  if ([...last].length !== 1) return null;
  const key = modifiers & BROWSER_MODIFIER.shift ? last.toUpperCase() : last;
  const letter = /[a-z]/i.test(last), digit = /\d/.test(last);
  return { key, code: letter ? `Key${last.toUpperCase()}` : digit ? `Digit${last}` : "", keyCode: letter || digit ? last.toUpperCase().charCodeAt(0) : 0, text: command ? "" : key, modifiers };
}

/** What went wrong, in words for the agent. */
const or = (why: string) => (e: unknown): never => {
  throw e instanceof AskedMeanwhile ? e : new StepError(why);
};
/** Something that may fail, but not because the page asks. */
const ifItCan = (e: unknown): void => {
  if (e instanceof AskedMeanwhile) throw e;
};

async function elementOf(page: LivePage, on: string): Promise<number> {
  const node = await page.find(on).catch(or(`"${on}" is neither the name of an element, such as e12, nor a CSS selector`));
  if (node === null) throw new StepError(`there is no ${on} on the page now. Names change when the page does: look at it again`);
  return node;
}

/** Run in the page, with an element as `this`. */
async function on<T>(page: LivePage, node: number, fn: string, ...args: unknown[]): Promise<T> {
  const { object } = await page.sendUnlessAsking<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId: node });
  const { result, exceptionDetails } = await page.sendUnlessAsking<{ result: { value?: unknown }; exceptionDetails?: { exception?: { description?: string } } }>("Runtime.callFunctionOn", {
    objectId: object.objectId, functionDeclaration: fn, arguments: args.map((value) => ({ value })), returnByValue: true, userGesture: true,
  });
  if (exceptionDetails) throw new StepError(exceptionDetails.exception?.description?.split("\n")[0] ?? "the page refused");
  return result.value as T;
}

/** What is over an element where it would be clicked: null when nothing is. A label counts as the field it is for. */
const IN_THE_WAY = `function (x, y) {
  const el = this.nodeType === 1 ? this : this.parentElement;
  let top = el.ownerDocument.elementFromPoint(x, y);
  while (top && top.shadowRoot && top !== el) {
    const inner = top.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === top) break;
    top = inner;
  }
  const holds = (a, b) => { for (let n = b; n; n = n.parentNode || n.host) if (n === a) return true; return false; };
  if (!top || holds(el, top) || holds(top, el) || [...(el.labels || [])].some((l) => holds(l, top))) return null;
  const name = top.getAttribute("aria-label") || top.id && "#" + top.id || (top.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 60);
  return top.tagName.toLowerCase() + (name ? ' "' + name + '"' : "");
}`;

/** Where it can be clicked, scrolled there. In the pixels of the page's view. */
async function placeOf(page: LivePage, name: string, node: number): Promise<{ x: number; y: number }> {
  await page.sendUnlessAsking("DOM.scrollIntoViewIfNeeded", { backendNodeId: node }).catch(ifItCan);
  const { quads } = await page.sendUnlessAsking<{ quads: number[][] }>("DOM.getContentQuads", { backendNodeId: node }).catch((e) => (ifItCan(e), { quads: [] as number[][] }));
  const { width, height } = page.view;
  for (const q of quads) {
    const xs = [q[0]!, q[2]!, q[4]!, q[6]!].map((v) => Math.min(width - 1, Math.max(0, v)));
    const ys = [q[1]!, q[3]!, q[5]!, q[7]!].map((v) => Math.min(height - 1, Math.max(0, v)));
    const [left, right, top, bottom] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    if (right - left < 1 || bottom - top < 1) continue;
    return { x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2) };
  }
  throw new StepError(`${name} can't be seen: it has no size, or is hidden`);
}

async function mouse(page: LivePage, type: "down" | "up" | "move", at: { x: number; y: number }, button: BrowserMouseButton = "none", clicks = 0, modifiers = 0): Promise<void> {
  const buttons = type === "up" || button === "none" ? 0 : button === "right" ? 2 : 1;
  const travels = type === "move" ? page.recorder?.moveTo(at.x, at.y) : 0;
  await page.unlessAsking(page.input({ t: "mouse", type, ...at, button, buttons, clicks, modifiers }));
  // In a video one sees it come.
  if (travels) await Bun.sleep(travels + 80);
}

async function reach(page: LivePage, name: string): Promise<{ node: number; at: { x: number; y: number } }> {
  const node = await elementOf(page, name);
  const at = await placeOf(page, name, node);
  // Inside a frame the point is counted from the frame's own corner.
  const local = await on<{ x: number; y: number }>(page, node, `function (x, y) {
    let w = (this.ownerDocument || document).defaultView;
    try { while (w && w.frameElement) { const r = w.frameElement.getBoundingClientRect(); x -= r.left + w.frameElement.clientLeft; y -= r.top + w.frameElement.clientTop; w = w.parent; } } catch {}
    return { x, y };
  }`, at.x, at.y);
  const over = await on<string | null>(page, node, IN_THE_WAY, local.x, local.y);
  if (over) throw new StepError(`${name} is behind ${over}`);
  return { node, at };
}

export async function press(page: LivePage, chord: string): Promise<void> {
  const k = parseChord(chord);
  if (!k) throw new StepError(`there is no key "${chord}". Examples: Enter, Escape, ArrowDown, a, Control+K`);
  for (const down of [true, false]) await page.unlessAsking(page.input({ t: "key", down, ...k, text: down ? k.text : "", location: 0, repeat: false }));
}

const PAGE_TEXT = "document.body ? document.body.innerText : ''";
const textIs = async (page: LivePage, text: string): Promise<boolean> => {
  const got = await page.unlessAsking(page.send<{ result: { value?: unknown } }>("Runtime.evaluate", { expression: PAGE_TEXT, returnByValue: true }).catch(() => null));
  return String(got?.result.value ?? "").toLowerCase().includes(text.toLowerCase());
};

/** At most `most` pieces, none of which cuts a letter. */
function piecesOf(text: string, most: number): string[] {
  const letters = [...new Intl.Segmenter().segment(text)].map((s) => s.segment);
  const each = Math.ceil(letters.length / most) || 1;
  return Array.from({ length: Math.ceil(letters.length / each) }, (_, i) => letters.slice(i * each, (i + 1) * each).join(""));
}

/** Do one step. A `StepError` says why it could not be done. */
export const doStep = (page: LivePage, step: Step): Promise<void> => {
  if (page.isAsking && step.do !== "answer") throw new StepError("the page asks something and does nothing else until it is answered: use the step answer");
  if (page.state.problem && !["wait", "back", "forward", "reload"].includes(step.do)) throw new StepError("the page did not load");
  return tryStep(page, step).catch((e) => {
    throw e instanceof AskedMeanwhile ? new StepError("the page asked something in the middle of it. Use the step answer, and then do this one again") : e;
  });
};

async function tryStep(page: LivePage, step: Step): Promise<void> {
  switch (step.do) {
    case "click": {
      const { at } = await reach(page, step.on);
      const held = step.keys ? parseChord(`${step.keys}+a`)?.modifiers : 0;
      if (held === undefined) throw new StepError(`"${step.keys}" are no keys to hold. Examples: Shift, Control+Alt`);
      const button = step.button ?? "left";
      await mouse(page, "move", at);
      for (let n = 1; n <= (step.times ?? 1); n++) {
        await mouse(page, "down", at, button, n, held);
        await mouse(page, "up", at, button, n, held);
      }
      break;
    }
    case "hover":
      await mouse(page, "move", (await reach(page, step.on)).at);
      break;
    case "drag": {
      const from = (await reach(page, step.on)).at;
      const to = await placeOf(page, step.to, await elementOf(page, step.to));
      await mouse(page, "move", from);
      await mouse(page, "down", from, "left", 1);
      for (const part of [0.25, 0.5, 0.75, 1]) await mouse(page, "move", { x: Math.round(from.x + (to.x - from.x) * part), y: Math.round(from.y + (to.y - from.y) * part) }, "left");
      await mouse(page, "up", to, "left", 1);
      break;
    }
    case "type":
      if (step.on !== undefined) {
        const node = await elementOf(page, step.on);
        await page.sendUnlessAsking("DOM.focus", { backendNodeId: node }).catch(or(`${step.on} takes no text`));
      }
      if (!step.add) {
        await page.unlessAsking(page.input({ t: "key", down: true, key: "", code: "", keyCode: 0, text: "", modifiers: 0, location: 0, repeat: false, commands: ["selectAll"] }));
        if (!step.text) await press(page, "Delete");
      }
      // In a video one sees it written.
      for (const part of page.recorder ? piecesOf(step.text, 30) : [step.text]) {
        if (part) await page.unlessAsking(page.input({ t: "text", text: part }));
        if (page.recorder) await Bun.sleep(40);
      }
      break;
    case "press":
      if (step.on !== undefined) await page.sendUnlessAsking("DOM.focus", { backendNodeId: await elementOf(page, step.on) }).catch(ifItCan);
      await press(page, step.key);
      break;
    case "choose": {
      const wanted = [step.option].flat();
      const missing = await page.unlessAsking(on<string | null>(page, await elementOf(page, step.on), CHOOSE, wanted));
      if (missing) throw new StepError(missing);
      break;
    }
    case "scroll":
      if (step.on !== undefined && step.by === undefined) {
        await page.sendUnlessAsking("DOM.scrollIntoViewIfNeeded", { backendNodeId: await elementOf(page, step.on) });
        break;
      }
      await page.unlessAsking(page.input({ t: "wheel", ...(step.on === undefined ? { x: Math.round(page.view.width / 2), y: Math.round(page.view.height / 2) } : (await reach(page, step.on)).at), dx: 0, dy: step.by ?? Math.round(page.view.height * 0.8), modifiers: 0 }));
      break;
    case "files": {
      const { ask } = page;
      if (step.on !== undefined) {
        await page.sendUnlessAsking("DOM.setFileInputFiles", { files: step.paths, backendNodeId: await elementOf(page, step.on) }).catch(or(`${step.on} takes no files, or one of these can't be read`));
      } else if (ask?.kind === "files") await page.answer({ t: "answer", ask: ask.id, paths: step.paths });
      else throw new StepError("the page asks for no file now: name its file field in on");
      break;
    }
    case "answer": {
      const { ask } = page;
      if (ask?.kind !== "dialog") throw new StepError("the page asks nothing now");
      await page.answer({ t: "answer", ask: ask.id, accept: step.accept, text: step.text });
      break;
    }
    case "wait": {
      const until = Date.now() + Math.min(MAX_WAIT_MS, step.ms ?? WAIT_MS);
      if (step.text === undefined && step.gone === undefined) {
        await Bun.sleep(until - Date.now());
        break;
      }
      while (!((step.text === undefined || (await textIs(page, step.text))) && (step.gone === undefined || !(await textIs(page, step.gone))))) {
        if (page.isAsking) break;
        if (Date.now() > until) throw new StepError(`after ${Math.round(Math.min(MAX_WAIT_MS, step.ms ?? WAIT_MS) / 1000)} s ${step.text !== undefined ? `"${step.text}" is still not there` : `"${step.gone}" is still there`}`);
        await Bun.sleep(200);
      }
      break;
    }
    default:
      await page.unlessAsking(page.move(step.do));
  }
  await page.settled();
  // A click on a list opens it on the user's screen. Here `choose` does it.
  if (page.ask?.kind === "choose") page.dropAsk();
}

/** What an option says, or its value. Answers what could not be found. */
const CHOOSE = `function (wanted) {
  if (!(this instanceof this.ownerDocument.defaultView.HTMLSelectElement)) return "it is no list with options: click it, and then what you want in it";
  const clean = (s) => s.trim().replace(/\\s+/g, " ").toLowerCase();
  const picked = [];
  for (const w of wanted) {
    const o = [...this.options].find((o) => clean(o.label) === clean(w)) || [...this.options].find((o) => o.value === w);
    if (!o) return 'there is no option "' + w + '", only: ' + [...this.options].slice(0, 50).map((o) => o.label.trim()).join(", ");
    if (o.disabled) return 'the option "' + w + '" is disabled';
    picked.push(o);
  }
  if (picked.length > 1 && !this.multiple) return "only one can be chosen here";
  for (const o of this.options) if (o.selected !== picked.includes(o)) o.selected = picked.includes(o);
  this.focus();
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return null;
}`;
