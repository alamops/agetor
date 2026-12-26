// Keys as a keyboard sends them (USB HID usages), for a device that takes
// nothing else: letters of an American keyboard, and the keys with a name.

const LETTER_A = 0x04;
const DIGIT_1 = 0x1e;
const DIGIT_0 = 0x27;
export const SHIFT = 0xe1;
export const COMMAND = 0xe3;

const PLAIN: Record<string, number> = { "\n": 0x28, "\t": 0x2b, " ": 0x2c, "-": 0x2d, "=": 0x2e, "[": 0x2f, "]": 0x30, "\\": 0x31, ";": 0x33, "'": 0x34, "`": 0x35, ",": 0x36, ".": 0x37, "/": 0x38 };
const SHIFTED: Record<string, string> = { "!": "1", "@": "2", "#": "3", $: "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0", _: "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", '"': "'", "~": "`", "<": ",", ">": ".", "?": "/" };

export const NAMED: Record<string, number> = {
  Enter: 0x28, Escape: 0x29, Backspace: 0x2a, Tab: 0x2b, Delete: 0x4c, Home: 0x4a, PageUp: 0x4b, End: 0x4d, PageDown: 0x4e, ArrowRight: 0x4f, ArrowLeft: 0x50, ArrowDown: 0x51, ArrowUp: 0x52,
};

export interface Stroke {
  usage: number;
  shift: boolean;
}

/** The key a letter is on, or null when that keyboard has none. */
export function strokeOf(letter: string): Stroke | null {
  if (/^[a-z]$/i.test(letter)) return { usage: LETTER_A + letter.toLowerCase().charCodeAt(0) - 97, shift: letter !== letter.toLowerCase() };
  if (/^[1-9]$/.test(letter)) return { usage: DIGIT_1 + Number(letter) - 1, shift: false };
  if (letter === "0") return { usage: DIGIT_0, shift: false };
  if (Object.hasOwn(PLAIN, letter)) return { usage: PLAIN[letter]!, shift: false };
  if (Object.hasOwn(SHIFTED, letter)) return { usage: strokeOf(SHIFTED[letter]!)!.usage, shift: true };
  return null;
}

/** All of it, or null when one letter can't be typed. */
export function strokesOf(text: string): Stroke[] | null {
  const strokes = [...text].map(strokeOf);
  return strokes.every((s) => s !== null) ? strokes : null;
}
