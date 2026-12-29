/** The messages of a terminal on the phone (docs/architecture/phone-terminal.md), as `messages.ts` checks them. */

export type TerminalKey =
  | "Enter" | "Backspace" | "Delete" | "Tab" | "Escape" | "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown" | "Home" | "End" | "PageUp" | "PageDown";

/** Whose terminals: those of a task, or those of a project. */
export type TerminalOwner = { kind: "task"; id: string } | { kind: "crew"; id: string };

/** What goes into a terminal names it: another one may have come on the screen meanwhile, and then it is not done. */
export type TerminalAct =
  /** As it is typed, control characters too. */
  | { kind: "text"; tab: string; text: string }
  | { kind: "paste"; tab: string; text: string }
  | { kind: "key"; tab: string; key: TerminalKey; ctrl: boolean; alt: boolean; shift: boolean }
  /** For a program that does its own scrolling: lines towards what is older, with the finger over this cell. */
  | { kind: "scroll"; tab: string; lines: number; x: number; y: number }
  /** A new shell in one of the `places`, or where one starts by itself. */
  | { kind: "new"; place: string | null }
  | { kind: "close"; tab: string };

export interface TerminalTabInfo {
  id: string;
  title: string;
  /** The folder it began in. */
  folder: string;
}

/** Cells beside each other that look the same. */
export interface TerminalRun {
  text: string;
  /** How many columns they take. */
  cells: number;
  /** 0 to 255 of the palette, or `RGB` and a color. Without it, the color of the terminal. */
  fg?: number;
  bg?: number;
  /** The sum of `MARKS`. */
  marks?: number;
}

export const RGB = 0x1000000;
export const MARKS = { bold: 1, dim: 2, italic: 4, underline: 8, inverse: 16, hidden: 32, strike: 64 } as const;

export interface TerminalLine {
  /** Its number. A line keeps it as it moves up into the history. */
  at: number;
  /** It goes on from the line above, which was too long. */
  wrapped: boolean;
  runs: TerminalRun[];
}

export interface TerminalMessages {
  "terminal-open": { id: string; view: string; owner: TerminalOwner };
  "terminal-show": { view: string; tab: string | null; cols: number; rows: number };
  "terminal-drawn": { view: string; n: number };
  "terminal-act": { view: string; act: TerminalAct };
  "terminal-close": { view: string };
  "terminal-state": { view: string; tabs: TerminalTabInfo[]; shown: string | null; places: { id: string; name: string }[] };
  "terminal-screen": {
    view: string; tab: string; n: number; cols: number; rows: number;
    /** Everything from before is gone. */
    fresh: boolean;
    /** Lines with a smaller number are gone. */
    first: number;
    /** The number of the first line on the screen. The ones before it are the history. */
    top: number;
    cursor: { x: number; at: number } | null;
    /** The program does its own scrolling. */
    scrolls: boolean;
    /** Those that changed. */
    lines: TerminalLine[];
  };
  "terminal-note": { view: string; text: string };
  "terminal-over": { view: string; reason: "gone" | "replaced" | "taken" | "failed" };
}
