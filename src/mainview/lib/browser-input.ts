// What the user does with a page in Agetor's own browser, as messages for the
// core. Pure, so that the rules about keys can be read and tested in one place.

import { BROWSER_MODIFIER, type BrowserClientMessage, type BrowserMouseButton, type BrowserProblem, shownAddress } from "../../shared/browser.ts";

type Modified = Pick<KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey">;
type Key = Pick<KeyboardEvent, "key" | "code" | "keyCode" | "location" | "repeat"> & Modified;

export const modifiersOf = (e: Modified): number =>
  (e.altKey ? BROWSER_MODIFIER.alt : 0) | (e.ctrlKey ? BROWSER_MODIFIER.ctrl : 0) | (e.metaKey ? BROWSER_MODIFIER.meta : 0) | (e.shiftKey ? BROWSER_MODIFIER.shift : 0);

const BUTTONS: BrowserMouseButton[] = ["left", "middle", "right", "back", "forward"];
export const buttonOf = (button: number): BrowserMouseButton => BUTTONS[button] ?? "none";

/** What a key means for the browser around the page, or null for one that goes to the page. */
export type BrowserShortcut = "address" | "reload" | "back" | "forward" | "copy" | "cut" | "paste" | "app";

/** The app's own: its text size, dictation, its settings, and the window's. */
const OF_THE_APP = new Set(["=", "+", "-", "0", "d", ",", "q", "h", "m", "n", "w"]);

export function shortcutOf(e: Modified & { key: string }, mac: boolean): BrowserShortcut | null {
  const main = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (!mac && e.altKey && !e.ctrlKey && (key === "ArrowLeft" || key === "ArrowRight")) return key === "ArrowLeft" ? "back" : "forward";
  if (!main || e.altKey) return null;
  if (OF_THE_APP.has(key)) return "app";
  if (e.shiftKey) return null;
  if (key === "l") return "address";
  if (key === "r") return "reload";
  if (key === "c") return "copy";
  if (key === "x") return "cut";
  if (key === "v") return "paste";
  if (mac && key === "[") return "back";
  if (mac && key === "]") return "forward";
  return null;
}

/** A key for the page. A letter with Ctrl or Cmd is a command and types nothing. */
export function keyMessage(e: Key, down: boolean, mac: boolean): BrowserClientMessage {
  // On Windows and Linux, AltGr comes as Ctrl with Alt and does type.
  const types = e.key.length === 1 && !e.metaKey && (!e.ctrlKey || (!mac && e.altKey));
  const text = !down ? "" : e.key === "Enter" && !e.metaKey && !e.ctrlKey ? "\r" : types ? e.key : "";
  return { t: "key", down, key: e.key, code: e.code, keyCode: e.keyCode, text, modifiers: modifiersOf(e), location: e.location, repeat: e.repeat };
}

const LINE_PX = 16;

/** A turn of the wheel in pixels. */
export function wheelBy(e: Pick<WheelEvent, "deltaX" | "deltaY" | "deltaMode">, height: number): { dx: number; dy: number } {
  const unit = e.deltaMode === 1 ? LINE_PX : e.deltaMode === 2 ? height : 1;
  return { dx: e.deltaX * unit, dy: e.deltaY * unit };
}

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
