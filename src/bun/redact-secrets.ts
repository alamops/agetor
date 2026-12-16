/**
 * The one redaction point for the text of an approval card (`registerTmuxPrompt`, `interactions.ts`): a sign-in code that
 * appears after `Paste code here if prompted >` never reaches a card, an event, a log or a client. It was `redactPaneSecrets`
 * of the terminal driver's screen reader; the rules did not change, and the text now comes from an agent host's request
 * rather than a terminal screen.
 */

/** One row of a wrapped code: a single token with no whitespace or control character. */
const PASTE_CODE_REDACT_ROW_RE = /^\s*[^\s\u0000-\u001f\u007f-\u009f]+\s*$/;

/**
 * Mask a code typed after `Paste code here if prompted >`. The code may be
 * longer than a line is wide, so it can wrap onto the lines below the prompt: when anything follows the marker, the rest
 * of that line is masked AND the lines under it (up to the next blank line) are dropped. When the
 * marker ends its row, the code can start on the row under it: the rows right
 * under a bare marker that look like a code (one token, no whitespace or control character)
 * are dropped and the marker's line is masked. Every other byte of the text,
 * including prose under an empty prompt, is returned unchanged.
 */
export function redactSecrets(text: string): string {
  if (!/Paste code here if prompted/i.test(text)) return text;
  const out: string[] = [];
  // "typed": drop every row up to the next blank; "bare": drop code-shaped rows.
  let dropping: "typed" | "bare" | null = null;
  let bare: { at: number; masked: string } | null = null;
  for (const line of text.split("\n")) {
    if (dropping === "typed") {
      if (line.trim() !== "") continue;
      dropping = null;
    } else if (dropping === "bare") {
      if (line.trim() !== "" && PASTE_CODE_REDACT_ROW_RE.test(line)) {
        out[bare!.at] = bare!.masked;
        continue;
      }
      dropping = null;
      bare = null;
    }
    const typed = line.match(/^(.*Paste code here if prompted\s*>)[ \t]*(\S.*)$/i);
    if (typed) {
      out.push(`${typed[1]} ••••`);
      dropping = "typed";
      continue;
    }
    out.push(line);
    const empty = line.match(/^(.*Paste code here if prompted\s*>)\s*$/i);
    if (empty) {
      dropping = "bare";
      bare = { at: out.length - 1, masked: `${empty[1]} ••••` };
    }
  }
  return out.join("\n");
}
