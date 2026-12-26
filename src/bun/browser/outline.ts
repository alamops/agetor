// A page in words, for an agent: what a screen reader would find in it, one
// thing on a line, each with a short name it can be used by
// (docs/architecture/browser.md#agents).

import type { LivePage } from "./page.ts";

/** One node of Chrome's accessibility tree. */
export interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  description?: { value?: unknown };
  properties?: { name: string; value: { value?: unknown } }[];
  childIds?: string[];
  backendDOMNodeId?: number;
}

const LINE_CHARS = 300;
/** Most of a page an agent gets at once. It can ask for a part of it. */
export const OUTLINE_CHARS = 16_000;

/** They say nothing themselves; what is in them does. */
const SILENT = new Set(["", "none", "generic", "presentation", "RootWebArea", "Iframe", "IframePresentational", "Section", "LabelText", "MenuListPopup"]);
const NOTHING = new Set(["InlineTextBox", "LineBreak", "ListMarker"]);
const ON_OFF = ["focused", "disabled", "required", "selected", "busy", "modal"];

const line = (v: unknown): string => String(v ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029\s]+/g, " ").trim().slice(0, LINE_CHARS);
const quoted = (v: unknown): string => JSON.stringify(line(v));

function stateOf(node: AxNode): string[] {
  const of = new Map((node.properties ?? []).map((p) => [p.name, p.value.value]));
  const out = ON_OFF.filter((k) => of.get(k) === true);
  for (const k of ["checked", "pressed"]) {
    const v = of.get(k);
    if (v === "true" || v === true) out.push(k);
    else if (v === "mixed") out.push(`${k}: partly`);
    else if (v === "false") out.push(`not ${k}`);
  }
  if (of.has("expanded")) out.push(of.get("expanded") === true ? "open" : "closed");
  if (of.get("invalid") !== undefined && of.get("invalid") !== "false") out.push("invalid");
  if (node.role?.value === "heading" && of.has("level")) out.push(`level ${String(of.get("level"))}`);
  if (typeof of.get("url") === "string") out.push(`to ${line(of.get("url"))}`);
  return out;
}

const roleOf = (n: AxNode): string => (n.ignored ? "" : String(n.role?.value ?? ""));
const isFocusable = (n: AxNode): boolean => n.properties?.some((p) => p.name === "focusable" && p.value.value === true) ?? false;

/** What the page has in it, by frame: the first is the page's own. The others hang on the element that holds them. */
export type AxFrame = { nodes: AxNode[]; holder: number | null };

/** `from`: only this element and what is in it. */
export function outlineOf(frames: AxFrame[], refOf: (backendNodeId: number) => string, from: number | null = null): string[] {
  const out: string[] = [];
  const ids = new Map(frames.map((f) => [f, new Map(f.nodes.map((n) => [n.nodeId, n]))]));
  const visit = (frame: AxFrame, node: AxNode, depth: number, said: string): void => {
    const byId = ids.get(frame)!;
    const children = (n: AxNode): AxNode[] =>
      (n.childIds ?? []).flatMap((id) => {
        const child = byId.get(id);
        if (!child || NOTHING.has(roleOf(child))) return [];
        return roleOf(child) === "" ? children(child) : [child];
      });
    const say = (parts: (string | false | undefined)[]) => out.push(`${"  ".repeat(depth)}- ${parts.filter(Boolean).join(" ")}`);
    const role = roleOf(node);
    const inside = children(node);
    const ref = () => node.backendDOMNodeId !== undefined && `[${refOf(node.backendDOMNodeId)}]`;
    if (role === "StaticText") return void (!said.includes(line(node.name?.value)) && say([quoted(node.name?.value)]));
    const text = inside.length > 0 && inside.every((c) => roleOf(c) === "StaticText") ? line(inside.map((c) => c.name?.value ?? "").join("")) : null;
    const name = line(node.name?.value) || (text ?? "");
    const silent = SILENT.has(role);
    if (silent && text !== null) return void (text && !said.includes(text) && say([quoted(text), ref()]));
    const shown = !silent || (role === "generic" && isFocusable(node));
    if (shown) {
      const value = line(node.value?.value);
      const state = stateOf(node);
      say([silent ? "element" : role, name && quoted(name), value && value !== name && `= ${quoted(value)}`, state.length > 0 && `(${state.join(", ")})`, ref()]);
      said = `${name} ${value}`;
    }
    const below = shown ? depth + 1 : depth;
    if (text === null || text !== name) for (const child of inside) visit(frame, child, below, said);
    const inner = frames.find((f) => f.holder !== null && f.holder === node.backendDOMNodeId);
    if (inner?.nodes[0]) visit(inner, inner.nodes[0], below, "");
    else if (role === "Iframe") say(["frame", name && quoted(name), "(of another site: what is in it can only be seen in a picture)", ref()]);
  };
  for (const frame of frames) {
    const root = from === null ? frame.nodes[0] : frame.nodes.find((n) => n.backendDOMNodeId === from);
    if (!root) continue;
    visit(frame, root, 0, "");
    break;
  }
  return out;
}

/** The lines that fit, and a note about the rest. */
export function clipLines(lines: string[], chars = OUTLINE_CHARS): string {
  let used = 0;
  const fits = lines.findIndex((l) => (used += l.length + 1) > chars);
  if (fits < 0) return lines.join("\n");
  return [...lines.slice(0, fits), `(${lines.length - fits} more lines: look at one of the elements above for what is in it)`].join("\n");
}

type FrameTree = { frame: { id: string }; childFrames?: FrameTree[] };

const framesIn = (t: FrameTree): string[] => (t.childFrames ?? []).flatMap((c) => [c.frame.id, ...framesIn(c)]);

/** The outline of a page, or of one element in it. */
export async function readOutline(page: LivePage, element: number | null): Promise<string[]> {
  const { frameTree } = await page.send<{ frameTree: FrameTree }>("Page.getFrameTree");
  const read = async (frameId?: string) => (await page.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", { frameId })).nodes;
  const frames: AxFrame[] = [{ nodes: await read(), holder: null }];
  for (const id of framesIn(frameTree)) {
    // A frame of another site belongs to another process, which isn't followed.
    const got = await Promise.all([read(id), page.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId: id })]).catch(() => null);
    if (got) frames.push({ nodes: got[0], holder: got[1].backendNodeId });
  }
  return outlineOf(frames, page.refOf, element);
}
