// Where a web link in Agetor opens (docs/architecture/browser.md#links): in the
// browser beside the task or project on the screen, in a window over a screen
// or a dialog that has no room for it, or in the user's own.
// Sign-in and token pages don't come here: they call `api.openExternal`.

import { toast } from "sonner";
import { api } from "@/lib/api";
import { browserInWindow, type BrowserLink, type BrowserPlace, browserPlace, openInBrowser, openInWindow } from "@/lib/browser";
import { crewNow } from "@/lib/crews";
import { isMacPlatform } from "@/lib/platform";
import { type BrowserProfile, browserUrl, MAIN_PROFILE } from "../../shared/browser.ts";
import { storedChoice } from "./stored-choice.ts";

export type LinksOpenIn = "agetor" | "own";
export const linksOpenIn = storedChoice<LinksOpenIn>("webLinksOpenIn", ["agetor", "own"], "agetor");

/** The click a link was followed with. Cmd, or Ctrl elsewhere, asks for the user's own browser. */
type Click = Pick<MouseEvent, "metaKey" | "ctrlKey">;

/** Makes way for the page when nothing is lost by it: true once it did. */
type StepAside = () => boolean;
let stepAside: StepAside | null = null;

/** The one dialog that closes for a page that opens under it. Returns what takes it back. */
export function onPageUnder(fn: StepAside): () => void {
  stepAside = fn;
  return () => {
    if (stepAside === fn) stepAside = null;
  };
}

const dialogs = (): number => document.querySelectorAll('[role="dialog"][aria-modal="true"]').length;

/** Whether a page beside the screen would not be seen now. */
function inTheWay(): boolean {
  const over = dialogs();
  return over > 1 || (over === 1 && !stepAside?.());
}

/** Once there is a Chrome there is one: only "none" is asked again. */
let found = false;
const hasBrowser = async (): Promise<boolean> => (found ||= await api.browserFound().catch(() => false));

/** For a page that belongs to no task or project on the screen. */
const NOBODYS: BrowserPlace = { owner: { kind: "crew", id: null }, crewId: null, beside: false };

/** Beside what is on the screen, or in a window over it where a page beside it would not be seen. */
function openHere(link: BrowserLink): void {
  const place = browserPlace();
  if (place?.beside && !inTheWay()) openInBrowser(place.owner, link);
  else openInWindow(browserInWindow() ?? place ?? NOBODYS, link);
}

/** Rejects, with a text for the user, when it opened nowhere. */
export async function openLinkOrThrow(url: string, click?: Click): Promise<void> {
  const wantsOwn = linksOpenIn.get() === "own" || (click && (isMacPlatform() ? click.metaKey : click.ctrlKey));
  if (!wantsOwn && browserUrl(url) && (await hasBrowser())) openHere({ url });
  else await openOutside(url);
}

async function openOutside(url: string): Promise<void> {
  const { opened } = await api.openExternal(url);
  if (!opened) throw new Error("The system did not open this link.");
}

const failed = (e: unknown) => void toast.error(e instanceof Error ? e.message : "Could not open link");

export const openLink = (url: string, click?: Click): void => void openLinkOrThrow(url, click).catch(failed);

export const openInOwnBrowser = (url: string): void => void openOutside(url).catch(failed);

// ── the menu of a link ──────────────────────────────────────────────────────

/** The profiles a link can open with, and the one a plain click takes. Null when it can't open in Agetor. */
export async function linkProfiles(url: string): Promise<{ profiles: BrowserProfile[]; standard: string } | null> {
  if (!browserUrl(url) || !(await hasBrowser())) return null;
  const profiles = await api.browserProfiles().catch(() => null);
  return profiles && { profiles, standard: crewNow(browserPlace()?.crewId ?? null)?.browserProfile ?? MAIN_PROFILE };
}

export const openLinkAs = (url: string, profile: string): void => openHere({ url, profile });

export interface LinkAsked {
  url: string;
  x: number;
  y: number;
}
let show: ((link: LinkAsked) => void) | null = null;

/** The one that draws the menu (`LinkMenu`). Returns what takes it back. */
export function onLinkMenu(fn: (link: LinkAsked) => void): () => void {
  show = fn;
  return () => {
    if (show === fn) show = null;
  };
}

export const showLinkMenu = (link: LinkAsked): void => show?.(link);

/** Whether the user selected text that goes beyond this link: they want the system's menu, with Copy.
 *  WebKit itself selects a link, or a word of it, right before it tells of a right-click. */
function inSelection(link: Element): boolean {
  const selection = window.getSelection();
  // A selection has no line breaks where the page shows none.
  const line = (text: string | null | undefined) => text?.replace(/\s+/g, " ").trim() ?? "";
  const text = line(selection?.toString());
  return text !== "" && selection!.containsNode(link, true) && !line(link.textContent).includes(text);
}

type RightClick = Pick<MouseEvent, "clientX" | "clientY" | "preventDefault" | "stopPropagation"> & { currentTarget: EventTarget | null };

/** `onContextMenu` of what opens a web link. */
export const linkMenu = (url: string) => (e: RightClick): void => {
  const link = e.currentTarget as Element;
  if (!browserUrl(url) || inSelection(link)) return;
  e.preventDefault();
  e.stopPropagation();
  // The menu key has no place of its own.
  const { left, bottom } = link.getBoundingClientRect();
  showLinkMenu(e.clientX || e.clientY ? { url, x: e.clientX, y: e.clientY } : { url, x: left, y: bottom });
};

/** For a button that opens a web link. */
export const linkTo = (url: string) => ({ onClick: (e: Click) => openLink(url, e), onContextMenu: linkMenu(url) });
