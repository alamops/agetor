// What a terminal shows, as lines for a phone (docs/architecture/phone-terminal.md#the-screen). The phone draws them and knows nothing of
// escape sequences: the terminal itself is here, in the same emulator as the panel on the computer.

import { type IBufferCell, type IMarker, Terminal } from "@xterm/headless";
import { MARKS, RGB, type TerminalAct, type TerminalKey, type TerminalLine, type TerminalMessages, type TerminalRun } from "@agetor/remote-protocol/terminal";

/** The most lines of the history that one update brings. */
const HISTORY = 300;
/** No more of it once it has this many runs. Then each line has many colors, and there is much to send. */
const HISTORY_RUNS = 3000;
/** Of the characters in one cell. A program can pile up marks on a letter without end. */
const MOST_IN_CELL = 32;
/** Lines that the emulator keeps, and the phone. */
const KEPT = 1000;
/** More output than this at once isn't shown line by line. Then the newest part of it is read, after a break for everything else that runs here. */
const MOST_WAITING = 256 * 1024;
const BREAK_MS = 200;
/** How long a program may say that it is in the middle of drawing. */
const MOST_DRAWING_MS = 150;

export type ScreenUpdate = Omit<TerminalMessages["terminal-screen"], "view" | "tab" | "n">;

interface Size {
  cols: number;
  rows: number;
}

export interface ScreenDeps {
  /** What the terminal printed lately. */
  recent(): Uint8Array;
  /** A program asked its terminal something, such as where the cursor is. */
  answer(text: string): void;
  /** There may be something new to show. */
  changed(): void;
}

export class Screen {
  private readonly term: Terminal;
  private readonly blank: IBufferCell;
  private waiting = 0;
  /** Output was left out. */
  private behind = false;
  /** What is read was printed before, and its questions were answered then. */
  private replays = 0;
  private closed = false;
  private showsCursor = true;
  /** The program wants the wheel of a mouse, in the form that is written here. */
  private sgrMouse = false;
  private drawingSince: number | null = null;

  /** Everything is sent again. */
  private fresh = true;
  private alternate = false;
  /** A line of the history that the emulator moves with its text, and its number. */
  private anchor: { marker: IMarker; at: number } | null = null;
  /** How many lines the emulator dropped at the top: a line's number is its place in the buffer and this. */
  private dropped = 0;
  private top = 0;
  private first = 0;
  /** What the phone has of the screen, by the number of the line. */
  private sent = new Map<number, string>();
  private sentRest = "";

  constructor(size: Size, private readonly deps: ScreenDeps) {
    this.term = new Terminal({ ...size, scrollback: KEPT, allowProposedApi: true });
    this.blank = this.term.buffer.active.getNullCell();
    this.term.onData((text) => {
      if (this.replays === 0) deps.answer(text);
    });
    const modes = (on: boolean) => (params: (number | number[])[]) => {
      if (params.includes(25)) this.showsCursor = on;
      if (params.includes(1006)) this.sgrMouse = on;
      return false;
    };
    this.term.parser.registerCsiHandler({ prefix: "?", final: "h" }, modes(true));
    this.term.parser.registerCsiHandler({ prefix: "?", final: "l" }, modes(false));
    this.term.parser.registerEscHandler({ final: "c" }, () => {
      this.showsCursor = true;
      this.sgrMouse = false;
      // It empties the emulator without a word to the anchor.
      this.fresh = true;
      return false;
    });
  }

  /** Reads what was printed before, and then takes another size, which the lines it has are broken for. */
  async start(size: Size): Promise<void> {
    await new Promise<void>((done) => this.replay(this.deps.recent(), done));
    this.resize(size);
  }

  resize({ cols, rows }: Size): void {
    if (this.closed || (cols === this.term.cols && rows === this.term.rows)) return;
    this.term.resize(cols, rows);
    this.fresh = true;
    this.deps.changed();
  }

  write(chunk: Uint8Array): void {
    if (this.closed || this.behind) return;
    if (this.waiting + chunk.length > MOST_WAITING) {
      this.behind = true;
      if (this.waiting === 0) this.catchUp();
      return;
    }
    this.waiting += chunk.length;
    this.term.write(chunk, () => {
      this.waiting -= chunk.length;
      if (this.closed) return;
      this.deps.changed();
      if (this.behind && this.waiting === 0) this.catchUp();
    });
  }

  private catchUp(): void {
    setTimeout(() => {
      if (this.closed) return;
      const recent = this.deps.recent();
      this.behind = false;
      // From the start of a line: the one it begins in may begin in the middle of a sequence.
      this.replay(recent.subarray(recent.indexOf(0x0a) + 1), () => this.deps.changed());
    }, BREAK_MS);
  }

  private replay(bytes: Uint8Array, done: () => void): void {
    this.replays++;
    this.waiting += bytes.length;
    this.term.write(bytes, () => {
      this.waiting -= bytes.length;
      this.replays--;
      if (this.closed) return done();
      done();
      if (this.behind && this.waiting === 0) this.catchUp();
    });
  }

  /** A program says that it is drawing, so what is there now is half of it. */
  get isDrawing(): boolean {
    if (!this.term.modes.synchronizedOutputMode) this.drawingSince = null;
    else this.drawingSince ??= Date.now();
    return this.drawingSince !== null && Date.now() - this.drawingSince < MOST_DRAWING_MS;
  }

  /** What changed since the last one. Null when nothing did. */
  next(): ScreenUpdate | null {
    const buffer = this.term.buffer.active;
    const { cols, rows } = this.term;
    const { baseY } = buffer;
    this.count(baseY, buffer.type === "alternate");
    const { fresh } = this;
    if (fresh) this.sent.clear();

    const top = baseY + this.dropped;
    const oldest = Math.max(this.dropped, top - HISTORY);
    // Lines that left the screen since the last update may have changed on it before they did.
    let from = fresh ? oldest : Math.max(this.top, oldest);

    const now = new Map<number, string>();
    const lines: TerminalLine[] = [];
    let runs = 0;
    for (let at = top + rows - 1; at >= from; at--) {
      const line = this.line(at);
      const key = JSON.stringify([line.wrapped, line.runs]);
      if (at >= top) now.set(at, key);
      else if ((runs += line.runs.length) > HISTORY_RUNS) {
        from = at + 1;
        break;
      }
      if (this.sent.get(at) !== key) lines.push(line);
    }
    lines.reverse();
    this.first = fresh || from > this.top ? from : Math.max(this.first, top - KEPT);
    this.top = top;
    this.sent = now;
    this.fresh = false;

    const rest = {
      cols, rows, first: this.first, top,
      cursor: this.showsCursor ? { x: Math.min(buffer.cursorX, cols - 1), at: top + buffer.cursorY } : null,
      scrolls: this.alternate || this.takesWheel,
    };
    const key = JSON.stringify(rest);
    if (!fresh && lines.length === 0 && key === this.sentRest) return null;
    this.sentRest = key;
    return { ...rest, fresh, lines };
  }

  private get takesWheel(): boolean {
    return this.sgrMouse && this.term.modes.mouseTrackingMode !== "none" && this.term.modes.mouseTrackingMode !== "x10";
  }

  /** Finds out how far the lines moved. When nothing says it any more, they are all new ones. */
  private count(baseY: number, alternate: boolean): void {
    const { anchor } = this;
    if (alternate !== this.alternate) this.fresh = true;
    this.alternate = alternate;
    if (!this.fresh && !alternate) {
      if (anchor) {
        if (anchor.marker.isDisposed || anchor.marker.line < 0) this.fresh = true;
        else this.dropped = anchor.at - anchor.marker.line;
      } else if (baseY >= KEPT) this.fresh = true;
    }
    anchor?.marker.dispose();
    this.anchor = null;
    if (this.fresh) this.dropped = 0;
    // The other buffer has no history, and takes no markers. The last line of the history is the newest one that no program can change.
    if (alternate || baseY === 0) return;
    const marker = this.term.registerMarker(-this.term.buffer.active.cursorY - 1);
    if (marker) this.anchor = { marker, at: baseY - 1 + this.dropped };
  }

  private line(at: number): TerminalLine {
    const line = this.term.buffer.active.getLine(at - this.dropped);
    const runs: TerminalRun[] = [];
    if (!line) return { at, wrapped: false, runs };
    let looks = "";
    /** Without what is empty at the end. */
    let used = 0;
    for (let x = 0; x < this.term.cols; x++) {
      const cell = line.getCell(x, this.blank);
      if (!cell || cell.getWidth() === 0) continue;
      const fg = cell.isFgDefault() ? undefined : cell.isFgRGB() ? RGB + cell.getFgColor() : cell.getFgColor();
      const bg = cell.isBgDefault() ? undefined : cell.isBgRGB() ? RGB + cell.getBgColor() : cell.getBgColor();
      const marks =
        (cell.isBold() ? MARKS.bold : 0) + (cell.isDim() ? MARKS.dim : 0) + (cell.isItalic() ? MARKS.italic : 0) + (cell.isUnderline() ? MARKS.underline : 0) +
        (cell.isInverse() ? MARKS.inverse : 0) + (cell.isInvisible() ? MARKS.hidden : 0) + (cell.isStrikethrough() ? MARKS.strike : 0);
      const same = `${fg},${bg},${marks},${cell.getWidth()}`;
      const chars = cell.getChars();
      const text = chars.length > MOST_IN_CELL ? [...chars].slice(0, MOST_IN_CELL / 2).join("") : chars || " ";
      const last = runs.at(-1);
      if (last && same === looks) {
        last.text += text;
        last.cells += cell.getWidth();
      } else {
        runs.push({ text, cells: cell.getWidth(), ...(fg === undefined ? {} : { fg }), ...(bg === undefined ? {} : { bg }), ...(marks ? { marks } : {}) });
      }
      looks = same;
      if (text !== " " || bg !== undefined || marks & (MARKS.inverse | MARKS.underline | MARKS.strike)) used = runs.length;
    }
    // Only a last run of nothing but spaces can go: they are the end of the line.
    runs.length = used;
    const end = runs.at(-1);
    if (end && end.bg === undefined && !end.marks) {
      // Not `trimEnd`, which takes other spaces too: those count as text here.
      const text = end.text.replace(/ +$/, "");
      end.cells -= end.text.length - text.length;
      end.text = text;
    }
    return { at, wrapped: line.isWrapped, runs };
  }

  /** What the shell gets for what the user did, as the program that runs in it asked for its keys. */
  encode(act: Exclude<TerminalAct, { kind: "new" | "close" }>): string {
    switch (act.kind) {
      case "text":
        return act.text;
      case "paste": {
        // An escape in it could end the brackets, and what follows would be typed.
        const text = act.text.replace(/\r?\n/g, "\r").replaceAll("\x1b", "");
        return this.term.modes.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text;
      }
      case "key":
        return key(act, this.term.modes.applicationCursorKeysMode);
      case "scroll": {
        const count = Math.abs(act.lines);
        if (this.takesWheel) return `\x1b[<${act.lines > 0 ? 64 : 65};${act.x + 1};${act.y + 1}M`.repeat(Math.ceil(count / 3));
        const arrow = { kind: "key", tab: act.tab, key: act.lines > 0 ? "ArrowUp" : "ArrowDown", ctrl: false, alt: false, shift: false } as const;
        return this.term.buffer.active.type === "alternate" ? this.encode(arrow).repeat(count) : "";
      }
    }
  }

  close(): void {
    this.closed = true;
    this.term.dispose();
  }
}

const LETTERS: Partial<Record<TerminalKey, string>> = { ArrowUp: "A", ArrowDown: "B", ArrowRight: "C", ArrowLeft: "D", End: "F", Home: "H" };
const NUMBERS: Partial<Record<TerminalKey, number>> = { Delete: 3, PageUp: 5, PageDown: 6 };

function key({ key, ctrl, alt, shift }: Extract<TerminalAct, { kind: "key" }>, application: boolean): string {
  const escape = alt ? "\x1b" : "";
  const held = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);
  switch (key) {
    case "Enter":
      return `${escape}\r`;
    case "Tab":
      return shift ? "\x1b[Z" : `${escape}\t`;
    case "Escape":
      return `${escape}\x1b`;
    case "Backspace":
      return escape + (ctrl ? "\b" : "\x7f");
  }
  // As in the panel on the computer: from word to word.
  if (held === 3 && key === "ArrowLeft") return "\x1bb";
  if (held === 3 && key === "ArrowRight") return "\x1bf";
  const letter = LETTERS[key];
  if (letter) return held > 1 ? `\x1b[1;${held}${letter}` : `\x1b${application ? "O" : "["}${letter}`;
  return held > 1 ? `\x1b[${NUMBERS[key]};${held}~` : `\x1b[${NUMBERS[key]}~`;
}
