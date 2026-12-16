// Splits text that arrives in pieces into lines, looking only at the new text (a line that spans many pieces is
// not rescanned each time), and bounds one line: a log that holds a single enormous line cannot grow memory
// or time without limit (T54 review).

/** The longest line kept. A longer one is dropped whole (up to its newline): no transcript or log record an
 *  agent writes is this large. */
export const MAX_LINE_CHARS = 8 * 1024 * 1024;

export class LineSplitter {
  private partial = "";
  private dropping = false;

  /** Feed the next piece; `onLine` gets every line it completes (empty lines too). */
  push(text: string, onLine: (line: string) => void): void {
    let start = 0;
    for (;;) {
      const nl = text.indexOf("\n", start);
      if (nl < 0) {
        this.append(text.slice(start));
        return;
      }
      this.append(text.slice(start, nl));
      if (this.dropping) this.dropping = false;
      else onLine(this.partial);
      this.partial = "";
      start = nl + 1;
    }
  }

  /** The writer is gone: a last line with no newline is complete. */
  finish(onLine: (line: string) => void): void {
    if (!this.dropping && this.partial !== "") onLine(this.partial);
    this.partial = "";
    this.dropping = false;
  }

  /** Characters held for the line in progress. */
  held(): number {
    return this.partial.length;
  }

  private append(piece: string): void {
    if (this.dropping || piece === "") return;
    if (this.partial.length + piece.length > MAX_LINE_CHARS) {
      this.partial = "";
      this.dropping = true;
      return;
    }
    this.partial += piece;
  }
}
