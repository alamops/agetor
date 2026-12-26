// The screen of a device in words, for an agent: one thing on a line, each
// with a short name it can be used by (docs/architecture/devices.md#agents).

import type { BrowserRect } from "../../shared/browser.ts";
import type { PageSpot } from "../../shared/page-comment.ts";
import type { Json } from "./agent-device.ts";

/** One part of a screen, as agent-device tells of it. */
export interface ScreenNode {
  ref: string;
  kind: string;
  type: string;
  label: string;
  value: string;
  id: string;
  depth: number;
  state: string[];
  rect: BrowserRect | null;
}

/** What it answered last for a device. */
export interface ScreenRead {
  nodes: ScreenNode[];
  /** Which answer it was: a name from another one is not taken for this one's. */
  generation: number | null;
  app: string;
}

const LINE_CHARS = 300;
const line = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v).replace(/[\u0000-\u001f\u007f\u2028\u2029\s]+/g, " ").trim().slice(0, LINE_CHARS) : "");

export function readScreen(data: Json): ScreenRead {
  const raw = (Array.isArray(data.nodes) ? data.nodes : []) as Json[];
  const nodes = raw.flatMap((n): ScreenNode[] => {
    // Neither the clock of the phone nor the keys of its keyboard are the app's. iOS only says that they are keys.
    if (typeof n.ref !== "string" || n.kind === "key" || n.systemBar || n.keyboardOwned || n.inputMethodWindow || n.visibleToUser === false) return [];
    const secret = n.password === true;
    const rect = n.rect as Partial<BrowserRect> | undefined;
    const isField = n.editable === true || /field|text-?area/.test(line(n.kind));
    // Android names a field after what is in it.
    const inIt = secret || n.hintShowing === true ? "" : line(n.value) || (isField ? line(n.text) : "");
    const named = [line(n.label), line(n.contentDescription)].find((l) => l && !(isField && l === inIt));
    const label = named || (isField ? line(n.placeholder) : line(n.text));
    return [{
      ref: n.ref, kind: line(n.kind) || "element", type: line(n.type), id: line(n.identifier), depth: Number(n.depth) || 0,
      label, value: inIt === label ? "" : inIt,
      state: [
        ...(n.enabled === false ? ["disabled"] : []), ...(n.selected === true ? ["selected"] : []), ...(n.focused === true ? ["focused"] : []),
        ...(n.checked === true ? ["checked"] : n.checked === false ? ["not checked"] : n.checked === "mixed" ? ["checked: partly"] : []),
        ...(n.interactionBlocked === "covered" ? ["covered"] : []), ...(n.hiddenContentAbove === true ? ["more above"] : []), ...(n.hiddenContentBelow === true ? ["more below"] : []),
      ],
      rect: rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) ? (rect as BrowserRect) : null,
    }];
  });
  return { nodes, generation: typeof data.refsGeneration === "number" ? data.refsGeneration : null, app: line(data.appBundleId) || line(data.appName) };
}

/** What only holds other parts says nothing. */
const HOLDS = /^(element|other|group|view|cell|cardview|collection|list|table|window|application|image|scroll-area)$/;
const isShown = (n: ScreenNode): boolean => !!(n.label || n.value) || !HOLDS.test(n.kind) || n.state.some((s) => s.startsWith("more ") || s === "checked" || s === "not checked");

export function linesOf({ nodes }: ScreenRead): string[] {
  const depths: number[] = [];
  return nodes.filter(isShown).map((n) => {
    // As deep as what is shown above it.
    while (depths.length && depths.at(-1)! >= n.depth) depths.pop();
    const indent = "  ".repeat(depths.length);
    depths.push(n.depth);
    return `${indent}- ${[n.kind, n.label && JSON.stringify(n.label), n.value && `= ${JSON.stringify(n.value)}`, n.state.length && `(${n.state.join(", ")})`, `[${n.ref}]`].filter(Boolean).join(" ")}`;
  });
}

const quoted = (v: string): string => `"${v.replace(/["\\]/g, "\\$&")}"`;

/**
 * What agent-device is to look for. `on`: a name from the last answer, `id=` with the name in the code, or words on the
 * screen. A name holds until something is done. After that its part is looked for by what it says, when only one says that.
 */
export function targetOf(on: string, read: ScreenRead | undefined, isFirst: boolean): string | null {
  if (!/^e\d+$/.test(on)) return on.startsWith("id=") ? `id=${quoted(on.slice(3))}` : `text=${quoted(on)}`;
  const node = read?.nodes.find((n) => n.ref === on);
  if (!node) return null;
  if (!isFirst) {
    const only = (same: (n: ScreenNode) => boolean) => read!.nodes.filter(same).length === 1;
    if (node.id && only((n) => n.id === node.id)) return `id=${quoted(node.id)}`;
    if (node.label && only((n) => n.label === node.label)) return `label=${quoted(node.label)}`;
  }
  return refOf(node, read!);
}

const refOf = (node: ScreenNode, { generation }: ScreenRead): string => `@${node.ref}${generation === null ? "" : `-s${generation}`}`;

/** The part an agent means with what it was shown, when only one is called that. What holds it may have its name too. */
function meant(on: string, before: ScreenRead | undefined, now: ScreenRead): ScreenNode | null {
  const was = before?.nodes.find((n) => n.ref === on);
  const id = on.startsWith("id=") ? on.slice(3) : was?.id;
  const words = /^e\d+$/.test(on) ? was?.label : on;
  for (const same of [(n: ScreenNode) => !!id && n.id === id, (n: ScreenNode) => !!words && n.label === words && !HOLDS.test(n.kind), (n: ScreenNode) => !!words && n.label === words]) {
    const [node, another] = now.nodes.filter(same);
    if (node && !another) return node;
  }
  return null;
}

/** agent-device doesn't look for a name everywhere it is told from: an empty field's can be only its hint. */
export function shownAs(on: string, before: ScreenRead | undefined, now: ScreenRead): string | null {
  const node = meant(on, before, now);
  return node && refOf(node, now);
}

/** The middle of it, as agent-device takes a place. */
export function middleOf(on: string, before: ScreenRead | undefined, now: ScreenRead): [string, string] | null {
  const rect = meant(on, before, now)?.rect;
  return rect ? [String(Math.round(rect.x + rect.width / 2)), String(Math.round(rect.y + rect.height / 2))] : null;
}

/** A part of the app as the place of a comment. */
export function spotOf(node: ScreenNode | null, { app }: ScreenRead, device: string, size: { width: number; height: number }, perPoint: number): PageSpot {
  const { x, y, width, height } = Object.fromEntries(Object.entries(node?.rect ?? {}).map(([k, v]) => [k, Math.round(v / perPoint)])) as Partial<BrowserRect>;
  return {
    url: "", title: "", ...size, device, ...(app && { app }),
    what: node ? [node.kind, node.label && JSON.stringify(node.label.slice(0, 80))].filter(Boolean).join(" ") : "the whole screen",
    lines: node ? [...(node.id ? [`Name in the code: ${node.id}`] : []), ...(node.type ? [`Kind: ${node.type}`] : []), ...(node.rect ? [`Box: ${width}x${height} at ${x},${y}`] : [])] : [],
  };
}
