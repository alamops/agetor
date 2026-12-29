import { afterEach, describe, expect, test } from "bun:test";
import type { TerminalAct, TerminalKey, TerminalLine } from "@agetor/remote-protocol/terminal";
import { encodeMessage } from "@agetor/remote-protocol/messages";
import { Screen, type ScreenUpdate } from "./screen.ts";

const open: Screen[] = [];
afterEach(() => open.splice(0).forEach((s) => s.close()));

function make(size = { cols: 20, rows: 4 }) {
  let recent = new Uint8Array();
  const answers: string[] = [];
  const screen = new Screen(size, { recent: () => recent, answer: (text) => void answers.push(text), changed: () => undefined });
  open.push(screen);
  const lines = new Map<number, string>();
  let last: ScreenUpdate | null = null;
  return {
    screen, answers, lines,
    printedBefore: (text: string) => void (recent = new TextEncoder().encode(text)),
    async print(text: string) {
      screen.write(new TextEncoder().encode(text));
      await Bun.sleep(5);
    },
    /** What a phone does with an update. */
    next() {
      const update = screen.next();
      if (!update) return null;
      last = update;
      encodeMessage("terminal-screen", { view: "v", tab: "t", n: 1, ...update });
      if (update.fresh) lines.clear();
      for (const line of update.lines) lines.set(line.at, textOf(line));
      for (const at of [...lines.keys()]) if (at < update.first || at >= update.top + update.rows) lines.delete(at);
      return update;
    },
    shown: () => Array.from({ length: last!.rows }, (_, i) => lines.get(last!.top + i)),
    all: () => [...lines.entries()].sort(([a], [b]) => a - b).map(([, text]) => text),
  };
}
const textOf = (line: TerminalLine) => line.runs.map((r) => r.text).join("");
const numbered = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}`);

describe("what a phone gets of a terminal", () => {
  test("only what changed, and nothing when nothing did", async () => {
    const t = make();
    await t.print("$ ls");
    expect(t.next()).toMatchObject({ fresh: true, first: 0, top: 0, cols: 20, rows: 4, cursor: { x: 4, at: 0 }, scrolls: false });
    expect(t.shown()).toEqual(["$ ls", "", "", ""]);
    expect(t.next()).toBeNull();
    await t.print(" -l");
    expect(t.next()).toMatchObject({ fresh: false, lines: [{ at: 0 }] });
    await t.print("\x1b[?25l");
    expect(t.next()).toMatchObject({ cursor: null, lines: [] });
  });

  test("a line keeps its number as it moves into the history", async () => {
    const t = make();
    await t.print(numbered(1, 4).join("\r\n"));
    t.next();
    await t.print("\r\nline 5\r\nline 6");
    // The two that moved up were there already.
    expect(t.next()).toMatchObject({ fresh: false, top: 2, lines: [{ at: 4 }, { at: 5 }] });
    expect(t.all()).toEqual(numbered(1, 6));
  });

  test("numbers stay right when the emulator forgets the oldest lines", async () => {
    const t = make();
    await t.print(numbered(1, 900).join("\r\n"));
    t.next();
    expect(t.all()).toEqual(numbered(597, 900));
    for (let i = 901; i <= 2500; i += 100) {
      await t.print(`\r\n${numbered(i, i + 99).join("\r\n")}`);
      expect(t.next()!.fresh).toBe(false);
    }
    expect(t.shown()).toEqual(numbered(2497, 2500));
    expect(t.all()).toEqual(numbered(1497, 2500));
  });

  test("more than it can tell of leaves no hole", async () => {
    const t = make();
    await t.print("line 1");
    t.next();
    for (const count of [600, 5000]) {
      await t.print(`\r\n${numbered(2, count).join("\r\n")}`);
      t.next();
      expect(t.all()).toEqual(numbered(count - 303, count));
    }
  });

  test("lines that a program moves on the screen are not the history's", async () => {
    const t = make();
    await t.print(numbered(1, 6).join("\r\n"));
    t.next();
    // Deletes the first line on the screen, then puts one in.
    await t.print("\x1b[H\x1b[M");
    expect(t.next()!.fresh).toBe(false);
    expect(t.all()).toEqual(["line 1", "line 2", "line 4", "line 5", "line 6", ""]);
    await t.print("\x1b[L\x1b[Hnew");
    t.next();
    expect(t.all()).toEqual(["line 1", "line 2", "new", "line 4", "line 5", "line 6"]);
  });

  test("a cleared history, a full screen program and another size start again", async () => {
    const t = make();
    await t.print(numbered(1, 9).join("\r\n"));
    t.next();
    await t.print("\x1b[H\x1b[2J\x1b[3J$ ");
    expect(t.next()).toMatchObject({ fresh: true, top: 0 });
    expect(t.all()).toEqual(["$", "", "", ""]);
    await t.print(`${numbered(1, 9).join("\r\n")}\x1b[?1049h\x1b[Hvim`);
    expect(t.next()).toMatchObject({ fresh: true, scrolls: true, top: 0 });
    expect(t.shown()).toEqual(["vim", "", "", ""]);
    await t.print("\x1b[?1049l");
    expect(t.next()).toMatchObject({ fresh: true, scrolls: false });
    expect(t.all()).toEqual(["$ line 1", ...numbered(2, 9)]);
    t.screen.resize({ cols: 10, rows: 3 });
    expect(t.next()).toMatchObject({ fresh: true, cols: 10, rows: 3 });
    expect(t.shown()).toEqual(numbered(7, 9));
  });

  test("what was printed before is broken for the phone, and its questions stay unanswered", async () => {
    const t = make({ cols: 40, rows: 4 });
    t.printedBefore("a long line that a computer has the room for\r\n\x1b[6n$ ");
    await t.screen.start({ cols: 12, rows: 6 });
    t.next();
    expect(t.shown()).toEqual(["a long line", "that a compu", "ter has the", "room for", "$", ""]);
    expect(t.answers).toEqual([]);
    await t.print("\x1b[6n");
    expect(t.answers).toEqual(["\x1b[5;3R"]);
  });

  test("colors, marks and wide letters", async () => {
    const t = make();
    await t.print("\x1b[1;31mred\x1b[0m \x1b[38;2;1;2;3;48;5;200mx\x1b[0m漢字 e\u0301  \x1b[7m \x1b[0m   ");
    expect(t.next()!.lines[0]!.runs).toEqual([
      { text: "red", cells: 3, fg: 1, marks: 1 },
      { text: " ", cells: 1 },
      { text: "x", cells: 1, fg: 0x1010203, bg: 200 },
      { text: "漢字", cells: 4 },
      { text: " e\u0301  ", cells: 4 },
      { text: " ", cells: 1, marks: 16 },
    ]);
  });

  test("only spaces go at the end of a line, and a cell has an end", async () => {
    const t = make();
    await t.print(`\u00a0\r\n\x1b[32m❯\x1b[0m\u00a0  \r\n\u3000 \r\na${"\u0301".repeat(30_000)}b`);
    const lines = t.next()!.lines.map((l) => l.runs);
    expect(lines.slice(0, 3)).toEqual([
      [{ text: "\u00a0", cells: 1 }],
      [{ text: "❯", cells: 1, fg: 2 }, { text: "\u00a0", cells: 1 }],
      // Its two columns, and then what is empty.
      [{ text: "\u3000", cells: 2 }],
    ]);
    expect(textOf({ at: 3, wrapped: false, runs: lines[3]! })).toMatch(/^a\u0301{15}b$/);
  });

  test("a terminal that is reset starts again, whatever it had", async () => {
    for (const before of [3, 100, 900]) {
      const t = make();
      await t.print(numbered(1, before).join("\r\n"));
      t.next();
      await t.print("\x1bc$ ");
      expect(t.next()).toMatchObject({ fresh: true, first: 0, top: 0 });
      expect(t.all()).toEqual(["$", "", "", ""]);
      await t.print(`\r\n${numbered(1, 6).join("\r\n")}`);
      expect(t.next()!.fresh).toBe(false);
      expect(t.all()).toEqual(["$", ...numbered(1, 6)]);
    }
  });

  test("a history of many colors is a shorter one, without a hole", async () => {
    const t = make({ cols: 100, rows: 4 });
    const colorful = (i: number) => Array.from({ length: 100 }, (_, x) => `\x1b[38;5;${(x + i) % 256}mx`).join("");
    await t.print(Array.from({ length: 200 }, (_, i) => colorful(i)).join("\r\n"));
    expect(t.next()).toMatchObject({ first: 196 - 30, top: 196, lines: { length: 34 } });
    await t.print(`\r\n${Array.from({ length: 50 }, (_, i) => colorful(i)).join("\r\n")}`);
    expect(t.next()).toMatchObject({ fresh: false, first: 246 - 30, top: 246, lines: { length: 34 } });
    await t.print("\x1b[0m\r\nplain");
    expect(t.next()).toMatchObject({ first: 216, top: 247, lines: { length: 1 } });
  });

  test("a flood is not read whole, and its end is there", async () => {
    const t = make();
    await t.print("line 0\r\n");
    t.next();
    const flood = new TextEncoder().encode("y\r\n".repeat(20_000));
    for (let i = 0; i < 50; i++) t.screen.write(flood);
    t.printedBefore(`cut\r\n${numbered(1, 50).join("\r\n")}`);
    await Bun.sleep(600);
    t.next();
    expect(t.shown()).toEqual(numbered(47, 50));
    await t.print("\r\nafter");
    t.next();
    expect(t.shown().at(-1)).toBe("after");
  });
});

describe("what the shell gets", () => {
  const press = (key: TerminalKey, held: Partial<Record<"ctrl" | "alt" | "shift", boolean>> = {}): TerminalAct & { kind: "key" } => ({ kind: "key", tab: "t", key, ctrl: false, alt: false, shift: false, ...held });

  test("keys, as the program asked for them", async () => {
    const { screen, print } = make();
    expect(screen.encode(press("ArrowUp"))).toBe("\x1b[A");
    expect(screen.encode(press("ArrowUp", { shift: true, ctrl: true }))).toBe("\x1b[1;6A");
    expect(screen.encode(press("ArrowLeft", { alt: true }))).toBe("\x1bb");
    expect(screen.encode(press("Tab", { shift: true }))).toBe("\x1b[Z");
    expect(screen.encode(press("Backspace"))).toBe("\x7f");
    expect(screen.encode(press("PageDown"))).toBe("\x1b[6~");
    expect(screen.encode(press("Delete", { ctrl: true }))).toBe("\x1b[3;5~");
    await print("\x1b[?1h");
    expect(screen.encode(press("ArrowUp"))).toBe("\x1bOA");
    expect(screen.encode(press("End"))).toBe("\x1bOF");
  });

  test("pasted text can't leave its brackets", async () => {
    const { screen, print } = make();
    const act: TerminalAct & { kind: "paste" } = { kind: "paste", tab: "t", text: "a\nb\x1b[201~\r\nrm" };
    expect(screen.encode(act)).toBe("a\rb[201~\rrm");
    await print("\x1b[?2004h");
    expect(screen.encode(act)).toBe("\x1b[200~a\rb[201~\rrm\x1b[201~");
  });

  test("scrolling goes to a program that does its own", async () => {
    const { screen, print } = make();
    const up: TerminalAct & { kind: "scroll" } = { kind: "scroll", tab: "t", lines: 4, x: 2, y: 1 };
    expect(screen.encode(up)).toBe("");
    await print("\x1b[?1049h");
    expect(screen.encode(up)).toBe("\x1b[A\x1b[A\x1b[A\x1b[A");
    await print("\x1b[?1000h\x1b[?1006h");
    expect(screen.encode(up)).toBe("\x1b[<64;3;2M\x1b[<64;3;2M");
    expect(screen.encode({ ...up, lines: -1 })).toBe("\x1b[<65;3;2M");
  });
});
