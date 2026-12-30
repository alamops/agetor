// Agetor's own browser (docs/architecture/browser.md): what the app and the
// core say to each other about it. Free of imports from either side.

import type { DeviceButton, DeviceId, DefaultDevices, DeviceSettings, DevicesFound, DevicesInUse, DeviceState, DeviceTool, ToolDownload } from "./device.ts";
import type { PageSpot } from "./page-comment.ts";

/** Whose browser it is. A project's id is null for the tasks without a project. */
export type BrowserOwner = { kind: "task"; id: string } | { kind: "crew"; id: string | null };

export const browserOwnerKey = (o: BrowserOwner): string => `${o.kind}:${o.id ?? ""}`;

export function parseBrowserOwner(v: unknown): BrowserOwner | null {
  const o = v as { kind?: unknown; id?: unknown } | null;
  if (typeof o !== "object" || o === null) return null;
  const named = typeof o.id === "string" && o.id.length > 0 && o.id.length <= 100;
  if (o.kind === "task" && named) return { kind: "task", id: o.id as string };
  if (o.kind === "crew" && (named || o.id === null)) return { kind: "crew", id: o.id as string | null };
  return null;
}

/** The accounts, sign-ins and site data a tab works with. */
export interface BrowserProfile {
  id: string;
  name: string;
  color: BrowserColor;
  agents: BrowserAgentUse;
}

/** Whether an agent may work with a profile: after asking the user once for each task, always, or never. */
export const BROWSER_AGENT_USES = ["ask", "always", "never"] as const;
export type BrowserAgentUse = (typeof BROWSER_AGENT_USES)[number];

/** The one that is always there. */
export const MAIN_PROFILE = "main";
/** Not a profile: each of its tabs starts empty and keeps nothing. */
export const INCOGNITO = "incognito";

/** Not a profile either: a tab in which a test runs, for the user to watch (`src/bun/browser/test-run.ts`). */
export const TEST_PROFILE = "test";
/** Nor is this: a tab with a phone or a tablet, which keeps its own accounts (docs/architecture/devices.md). */
export const DEVICE_PROFILE = "device";

/** White text on each of them can be read. */
export const BROWSER_COLORS = {
  blue: "#2563eb", orange: "#b45309", green: "#15803d", purple: "#7c3aed", pink: "#be185d", teal: "#0f766e", red: "#b91c1c", gray: "#52525b",
} as const;
export type BrowserColor = keyof typeof BROWSER_COLORS;

export interface BrowserProfilePatch {
  name?: string;
  color?: BrowserColor;
  agents?: BrowserAgentUse;
}

/** Check a `PATCH /browser/profiles/:id` body. */
export function parseProfilePatch(raw: unknown): BrowserProfilePatch | { error: string } {
  const { name, color, agents } = (raw ?? {}) as { name?: unknown; color?: unknown; agents?: unknown };
  const out: BrowserProfilePatch = {};
  if (name !== undefined) {
    if (typeof name !== "string" || !name.trim()) return { error: "name required" };
    out.name = name.trim().replace(/\s+/g, " ");
    if (out.name.length > BROWSER_LIMITS.profileName) return { error: `name must be at most ${BROWSER_LIMITS.profileName} characters` };
    if (out.name.toLowerCase() === INCOGNITO) return { error: "Incognito is taken" };
  }
  if (color !== undefined) {
    if (typeof color !== "string" || !Object.hasOwn(BROWSER_COLORS, color)) return { error: "unknown color" };
    out.color = color as BrowserColor;
  }
  if (agents !== undefined) {
    if (!BROWSER_AGENT_USES.includes(agents as BrowserAgentUse)) return { error: `agents must be one of ${BROWSER_AGENT_USES.join(", ")}` };
    out.agents = agents as BrowserAgentUse;
  }
  return out;
}

/** The Chrome Agetor can get when there is none on the computer. */
export interface BrowserDownload {
  /** Offer it: there is no browser, or the one that was downloaded is old. */
  offer: "missing" | "old" | null;
  /** Bytes so far while it comes. */
  progress: { got: number; total: number } | null;
  failed: string | null;
}

/** Why a page isn't there. `code` is the browser's own name for it, like `ERR_CONNECTION_REFUSED`. */
export type BrowserProblem =
  | { kind: "load"; code: string }
  /** The site's certificate isn't trusted. The user can go on. */
  | { kind: "certificate"; code: string }
  | { kind: "crashed" }
  /** Its profile is open in a Chrome window, where the user goes on until they close it. */
  | { kind: "window" }
  /** The browser itself did not start. */
  | { kind: "no-browser"; text: string }
  /** The phone or tablet did not start, or ended. */
  | { kind: "device"; text: string }
  /** A program it needs besides those of its maker, which Agetor can get. */
  | { kind: "tool"; tool: DeviceTool };

export interface BrowserTab {
  id: string;
  /** Empty for a new tab. */
  url: string;
  title: string;
  /** A profile's id, `INCOGNITO`, `TEST_PROFILE` or `DEVICE_PROFILE`. */
  profile: string;
  /** An agent opened it. */
  agents: boolean;
  /** An agent makes a video of it. */
  recording: boolean;
  /** The size an agent gave the page, or that of the device. Null for that of the panel. */
  size: { width: number; height: number } | null;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  problem: BrowserProblem | null;
  /** The site shows a check that somebody is a person in place of the page. */
  checksHuman: boolean;
  /** What it has in place of a page. */
  device: DeviceState | null;
  /** The phone on whose screen it is (docs/architecture/live-view.md). */
  phone: string | null;
}

/** Something the page waits for that a page without a window can't show itself. */
export type BrowserAsk =
  | { kind: "choose"; id: string; rect: BrowserRect; options: BrowserOption[] }
  | { kind: "dialog"; id: string; type: "alert" | "confirm" | "prompt" | "beforeunload"; message: string; value: string }
  | { kind: "files"; id: string; multiple: boolean };

export interface BrowserOption {
  label: string;
  group: string | null;
  selected: boolean;
  disabled: boolean;
}

/** In the page's own pixels, from the top left of what is shown. */
export interface BrowserRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Something on the page, in a few words. */
export interface BrowserSpot {
  rect: BrowserRect;
  what: string;
}

export interface BrowserPicked {
  rect: BrowserRect;
  spot: PageSpot;
  /** Around it, without what is typed in fields: a PNG in base64, and which part of the page it shows. */
  picture: { png: string; shows: BrowserRect } | null;
  /** On a device, whose picture the panel has itself: the fields to leave out of it. */
  hide?: BrowserRect[];
}

/** A comment an agent pinned on the page that is shown. */
export interface BrowserPin {
  id: string;
  /** Its number among those of the task. */
  n: number;
  by: string;
  /** What it is on, in a few words. */
  what: string;
  text: string;
  /** The step that has it now. */
  with: string | null;
  rect: BrowserRect;
}

/** Shift, Ctrl, Alt and Cmd, as the browser counts them. */
export const BROWSER_MODIFIER = { alt: 1, ctrl: 2, meta: 4, shift: 8 } as const;

export type BrowserMouseButton = "none" | "left" | "middle" | "right" | "back" | "forward";

/** From the panel to the core. */
export type BrowserClientMessage =
  /** Which tab is on the screen and how large, in the panel's pixels. */
  | { t: "show"; tab: string | null; width: number; height: number; scale: number }
  /** The last picture is drawn: send the next one. */
  | { t: "drawn" }
  /** Without a profile, in the owner's default one. Beside the tab `after`, or else at the end. */
  | { t: "open"; url: string; profile?: string; after?: string }
  /** What phones and tablets there are. */
  | { t: "devices" }
  /** Put one into a tab, or into a new one, which goes where `open` says. */
  | { t: "device"; tab: string | null; device: DeviceId; fresh?: boolean; after?: string }
  /** Change how the shown device is set, or with nothing in it only ask. */
  | { t: "set"; change: Partial<DeviceSettings> }
  /** How many devices may run at once; null: any number. */
  | { t: "deviceLimit"; limit: number | null }
  /** Get the program the shown device needs. */
  | { t: "getTool" }
  /** A button of the shown device. */
  | { t: "press"; button: DeviceButton }
  /** Load its page again with other accounts. */
  | { t: "profile"; tab: string; profile: string }
  /** Get a Chrome. */
  | { t: "download" }
  | { t: "close"; tab: string }
  /** Close these and keep `tab`, which is shown when the shown one goes. */
  | { t: "closeOthers"; tab: string; others: string[] }
  /** Its address again in a tab beside it, with the same accounts. */
  | { t: "duplicate"; tab: string }
  /** Bring the tab back that the user closed last. */
  | { t: "reopen" }
  | { t: "go"; tab: string; url: string }
  | { t: "history"; tab: string; to: "back" | "forward" | "reload" | "stop" }
  /** As large as the panel again. */
  | { t: "fit"; tab: string }
  /** Open the page although its certificate isn't trusted. */
  | { t: "trust"; tab: string }
  /** Go on in a Chrome window with the same accounts, or here again. */
  | { t: "window"; tab: string; open: boolean }
  | { t: "mouse"; type: "down" | "up" | "move"; x: number; y: number; button: BrowserMouseButton; buttons: number; clicks: number; modifiers: number }
  | { t: "wheel"; x: number; y: number; dx: number; dy: number; modifiers: number }
  | { t: "key"; down: boolean; key: string; code: string; keyCode: number; text: string; modifiers: number; location: number; repeat: boolean }
  /** What an input method shows before it is done. */
  | { t: "compose"; text: string; start: number; end: number }
  | { t: "text"; text: string }
  | { t: "copy"; cut: boolean }
  /** Where the user points to comment on something. */
  | { t: "point"; x: number; y: number }
  /** From there to what is around it, inside it or beside it. */
  | { t: "step"; to: "out" | "in" | "next" | "previous" }
  /** Describe what is there, what is in an area, or else what was last pointed at. */
  | { t: "pick"; on: { x: number; y: number } | BrowserRect | null }
  /** Take a pinned comment away. */
  | { t: "unpin"; id: string }
  | { t: "answer"; ask: string; choice?: number[]; accept?: boolean; text?: string; paths?: string[] };

/** From the core to the panel. A picture comes as a binary message (`packBrowserFrame`). */
export type BrowserServerMessage =
  | { t: "profiles"; profiles: BrowserProfile[]; standard: string; devices: DefaultDevices }
  | { t: "download"; download: BrowserDownload }
  /** `canReopen`: the user closed one that can come back. */
  | { t: "tabs"; tabs: BrowserTab[]; canReopen: boolean }
  /** The answer to `devices`: one entry for each system this computer can have. */
  | { t: "devices"; found: DevicesFound[]; use: DevicesInUse }
  /** How the shown device is set. */
  | { t: "settings"; settings: DeviceSettings }
  /** How far a program for a device is on its way. */
  | { t: "tool"; download: ToolDownload }
  /** Bring this tab to the screen: the user or a page opened it. */
  | { t: "shown"; tab: string | null }
  | { t: "cursor"; cursor: string }
  | { t: "copied"; text: string }
  /** What is under the pointer of a user who comments. */
  | { t: "pointed"; at: BrowserSpot | null }
  /** The answer to `pick`. Null when it is gone. */
  | { t: "picked"; picked: BrowserPicked | null }
  /** The comments pinned on the shown page, where their elements are now. */
  | { t: "pins"; pins: BrowserPin[] }
  /** What the shown page waits for, null when it no longer does. */
  | { t: "ask"; ask: BrowserAsk | null }
  /** Something the browser did not do, to say once. */
  | { t: "notice"; text: string; url: string | null };

export interface BrowserFrame {
  tab: string;
  /** The page's size in its own pixels. */
  width: number;
  height: number;
  /** Quarter turns to the right that put the picture upright. */
  turn: number;
  image: Uint8Array;
}

/** `[tab id's length][tab id][turn][width][height][the picture]` */
export function packBrowserFrame({ tab, width, height, turn, image }: BrowserFrame): Uint8Array<ArrayBuffer> {
  const id = new TextEncoder().encode(tab);
  const out = new Uint8Array(1 + id.length + 5 + image.length);
  const view = new DataView(out.buffer);
  out[0] = id.length;
  out.set(id, 1);
  out[1 + id.length] = turn;
  view.setUint16(2 + id.length, width);
  view.setUint16(4 + id.length, height);
  out.set(image, 6 + id.length);
  return out;
}

export function unpackBrowserFrame(data: ArrayBuffer): BrowserFrame {
  const bytes = new Uint8Array(data);
  const view = new DataView(data);
  const n = bytes[0]!;
  return {
    tab: new TextDecoder().decode(bytes.subarray(1, 1 + n)),
    turn: bytes[1 + n]!,
    width: view.getUint16(2 + n),
    height: view.getUint16(4 + n),
    image: bytes.subarray(6 + n),
  };
}

export const BROWSER_LIMITS = { tabs: 20, url: 4000, text: 1_000_000, profiles: 30, profileName: 40 } as const;

const SEARCH = "https://www.google.com/search?q=";

/** This computer's own names. */
export function isLocalHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || h === "0.0.0.0" || /^127\.\d+\.\d+\.\d+$/.test(h);
}

/** Whether a host is this computer or in its network. A number in front doesn't make it one: `10.example.com` is anybody's. */
export const isPrivateHost = (host: string): boolean =>
  isLocalHost(host) || /\.local$/i.test(host) || (/^\d+(\.\d+){3}$/.test(host) && /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(host));

/** The page an address leads to, or null when this browser doesn't open it. */
export function browserUrl(address: string): string | null {
  if (address.length > BROWSER_LIMITS.url || !URL.canParse(address)) return null;
  const url = new URL(address);
  return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
}

/**
 * What was typed into the address field, as an address: a page, a host with or
 * without a port, or words to search for. Null for nothing, and for an address
 * this browser doesn't open, like `file:`.
 */
export function addressFrom(typed: string): string | null {
  const text = typed.trim();
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) return browserUrl(text);
  const host = /^(\[[0-9a-f:]+\]|[^\s/?#:]+)(:\d{1,5})?([/?#]\S*)?$/i.exec(text);
  if (host) {
    const [, name, port] = host;
    const named = isLocalHost(name!) || name!.startsWith("[") || port !== undefined || /^[^.]+(\.[^.]+)*\.([a-z]{2,}|\d+)$/i.test(name!);
    if (named) return browserUrl(`${isPrivateHost(name!) || !/[.:]/.test(name!) ? "http" : "https"}://${text}`);
  } else if (/^([a-z][a-z0-9+.-]*:\/\/|(about|blob|data|file|javascript|mailto|tel|view-source|chrome|edge):)/i.test(text)) return null;
  return browserUrl(SEARCH + encodeURIComponent(text));
}

/** An address the way the address field shows it: without `http://` and a lone slash at the end. */
export function shownAddress(url: string): string {
  if (!URL.canParse(url)) return url;
  const bare = url.replace(/^https?:\/\//, "");
  return bare.indexOf("/") === bare.length - 1 ? bare.slice(0, -1) : bare;
}

/** What a tab is called. */
export const tabLabel = (tab: Pick<BrowserTab, "title" | "url">): string => tab.title.trim() || (tab.url ? shownAddress(tab.url) : "New tab");

export interface ProblemText {
  title: string;
  text: string;
  /** Chrome's name for it, small below the rest. */
  code: string | null;
}

/** Why a page isn't there, in words. */
export function problemText(problem: BrowserProblem, url: string): ProblemText {
  const host = URL.canParse(url) ? new URL(url).host : shownAddress(url);
  switch (problem.kind) {
    case "crashed":
      return { title: "This page stopped working", text: "Load it again to go on.", code: null };
    case "window":
      return { title: "This profile is open in a Chrome window", text: "Go on in that window. When you are done, press Continue here: the window closes, and your sign-ins stay.", code: null };
    case "no-browser":
      return { title: "The browser did not start", text: problem.text, code: null };
    case "device":
      return { title: "This device isn't running", text: problem.text, code: null };
    case "tool":
      return { title: "This device can't be shown yet", text: `${problem.tool} is missing.`, code: null };
    case "certificate":
      return { title: `${host} could not prove who it is`, text: "Its certificate isn't trusted. That is common for a site on your own computer. Anywhere else, somebody may be reading along.", code: problem.code };
    case "load": {
      const text: Record<string, string> = {
        ERR_CONNECTION_REFUSED: `Nothing answers at ${host}. Is its server running?`,
        ERR_NAME_NOT_RESOLVED: `There is no site called ${host}.`,
        ERR_INTERNET_DISCONNECTED: "This computer is not connected to the internet.",
        ERR_CONNECTION_TIMED_OUT: `${host} took too long to answer.`,
        ERR_TIMED_OUT: `${host} took too long to answer.`,
        ERR_SSL_PROTOCOL_ERROR: `${host} does not speak https. Try its address with http:// in front.`,
        ERR_EMPTY_RESPONSE: `${host} answered with nothing.`,
        ERR_CONNECTION_RESET: `${host} ended the connection.`,
      };
      return { title: "This page did not load", text: text[problem.code] ?? `${host} can't be shown.`, code: problem.code };
    }
  }
}
