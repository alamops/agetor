// Where a web link in Agetor opens (docs/architecture/browser.md#links): in the
// browser beside the task or project on the screen, or in the user's own.
// Sign-in and token pages don't come here: they call `api.openExternal`.

import { toast } from "sonner";
import { api } from "@/lib/api";
import { browserPlace, openInBrowser } from "@/lib/browser";
import { isMacPlatform } from "@/lib/platform";
import { browserUrl } from "../../shared/browser.ts";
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

/** Whether a page that opens now would be seen. */
function inTheWay(): boolean {
  const over = document.querySelectorAll('[role="dialog"][aria-modal="true"]').length;
  return over > 1 || (over === 1 && !stepAside?.());
}

/** Once there is a Chrome there is one: only "none" is asked again. */
let found = false;
const hasBrowser = async (): Promise<boolean> => (found ||= await api.browserFound().catch(() => false));

/** Rejects, with a text for the user, when it opened nowhere. */
export async function openLinkOrThrow(url: string, click?: Click): Promise<void> {
  const wantsOwn = linksOpenIn.get() === "own" || (click && (isMacPlatform() ? click.metaKey : click.ctrlKey));
  const place = browserPlace();
  if (!wantsOwn && place && browserUrl(url) && (await hasBrowser()) && !inTheWay()) return openInBrowser(place, url);
  const { opened } = await api.openExternal(url);
  if (!opened) throw new Error("The system did not open this link.");
}

export function openLink(url: string, click?: Click): void {
  openLinkOrThrow(url, click).catch((e: unknown) => toast.error(e instanceof Error ? e.message : "Could not open link"));
}
