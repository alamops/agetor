/** The messages of the live view (docs/architecture/live-view.md), as `messages.ts` checks them. */

export type LiveKey = "Enter" | "Backspace" | "Delete" | "Tab" | "Escape" | "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown";
export type LiveButton = "home" | "back" | "recents" | "turn";

export type LiveAct =
  | { kind: "tap"; tab: string; x: number; y: number }
  | { kind: "touch"; tab: string; phase: "down" | "move" | "up"; x: number; y: number }
  | { kind: "scroll"; tab: string; x: number; y: number; dx: number; dy: number }
  | { kind: "text"; tab: string; text: string }
  | { kind: "key"; tab: string; key: LiveKey }
  | { kind: "press"; tab: string; button: LiveButton }
  | { kind: "go"; tab: string; address: string }
  | { kind: "move"; tab: string; to: "back" | "forward" | "reload" | "stop" }
  /** A new tab, with nothing in it when the address is empty. */
  | { kind: "open"; address: string }
  | { kind: "close"; tab: string }
  | { kind: "answer"; ask: string; accept: boolean; choice: number | null; text: string | null }
  | { kind: "devices" }
  /** A new tab with a device. */
  | { kind: "device"; device: string; fresh: boolean };

export interface LiveTab {
  id: string;
  title: string;
  address: string;
  accounts: string | null;
  agents: boolean;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  problem: string | null;
  watchOnly: boolean;
  device: { platform: "ios" | "android"; os: string; buttons: LiveButton[] } | null;
}

export type LiveAsk =
  | { kind: "choose"; id: string; options: { label: string; group: string | null; selected: boolean; disabled: boolean }[] }
  | { kind: "dialog"; id: string; type: "alert" | "confirm" | "prompt" | "beforeunload"; message: string; value: string }
  | { kind: "files"; id: string };

export interface LiveMessages {
  "live-open": { id: string; live: string; taskId: string };
  "live-show": { live: string; n: number; tab: string | null; width: number; height: number; scale: number; wide: boolean };
  "live-drawn": { live: string; n: number };
  "live-act": { live: string; act: LiveAct };
  "live-close": { live: string };
  "live-state": { live: string; shows: number; tabs: LiveTab[]; shown: string | null; ask: LiveAsk | null; typing: boolean };
  "live-devices": { live: string; systems: { platform: "ios" | "android"; missing: string | null; devices: { id: string; name: string; os: string; running: boolean }[] }[] };
  "live-note": { live: string; text: string };
  "live-picture": {
    live: string; tab: string; n: number; width: number; height: number; across: number; down: number;
    x: number; y: number; partWidth: number; partHeight: number; bytes: Uint8Array;
  };
  "live-over": { live: string; reason: "gone" | "replaced" | "failed" };
}
