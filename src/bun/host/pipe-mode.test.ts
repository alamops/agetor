import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MAX_RECORD_BYTES, RecordTooLargeError, openHostLog } from "./log.ts";
import { MAX_RECORD_LINE_CHARS, appendOutput, makeRedactor, readLines } from "./pipe-mode.ts";

const root = mkdtempSync(path.join(tmpdir(), "apm-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const open = () => openHostLog(path.join(root, `p${(n += 1)}.log`));

describe("appendOutput", () => {
  test("a line whose record fits is one record, however long (a 32M-character line)", () => {
    const log = open();
    appendOutput(log, "out", "y".repeat(32 * 1024 * 1024));
    expect(log.lastSeq).toBe(1);
    log.close();
  });

  test("a line that would serialise past the record limit is cut into pieces that each fit, in order, lossless", () => {
    const log = open();
    const line = '"'.repeat(50 * 1024 * 1024); // 100 MB once escaped
    appendOutput(log, "err", line);
    expect(log.lastSeq).toBe(5); // 12M + 12M + 12M + 12M + 2M
    expect(log.size).toBeLessThan(MAX_RECORD_BYTES * 5);
    log.close();
  });

  test("a surrogate pair is never split between two pieces", () => {
    const log = open();
    const got: string[] = [];
    const spy = Object.create(log, { append: { value: (r: { line: string }) => (got.push(r.line), log.append(r as never)) } });
    const line = `${"a".repeat(MAX_RECORD_LINE_CHARS - 1)}😀${'"'.repeat(60 * 1024 * 1024)}`;
    appendOutput(spy, "out", line);
    expect(got.length).toBeGreaterThan(1);
    expect(got[0]!.endsWith("a")).toBe(true); // the pair moved whole to the next piece
    expect(got[1]!.startsWith("😀")).toBe(true);
    expect(got.join("")).toBe(line);
    log.close();
  });

  test("the log itself refuses a record over the limit with a distinct error instead of writing what a reader can't read", () => {
    const log = open();
    expect(() => log.append({ k: "out", line: "z".repeat(MAX_RECORD_BYTES + 10) })).toThrow(RecordTooLargeError);
    expect(log.lastSeq).toBe(0);
    expect(log.size).toBe(0);
    log.close();
  });
});

describe("readLines and makeRedactor", () => {
  test("lines split across chunks, with CRLF and a last line with no newline", async () => {
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("ab"));
        c.enqueue(enc.encode("c\r\nde"));
        c.enqueue(enc.encode("f\n\nlast"));
        c.close();
      },
    });
    const lines: string[] = [];
    await readLines(stream, (l) => lines.push(l)).done;
    expect(lines).toEqual(["abc", "def", "", "last"]);
  });

  test("a multi-byte character split across chunks stays whole", async () => {
    const bytes = new TextEncoder().encode("é😀\n");
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (const b of bytes) c.enqueue(new Uint8Array([b]));
        c.close();
      },
    });
    const lines: string[] = [];
    await readLines(stream, (l) => lines.push(l)).done;
    expect(lines).toEqual(["é😀"]);
  });

  test("redaction replaces every occurrence, longest first, plain and JSON-escaped, and ignores empty strings", () => {
    const r = makeRedactor(["", "abc", "abcdef", 'q"x']);
    expect(r("abcdef abc abc")).toBe("[redacted] [redacted] [redacted]");
    expect(r(JSON.stringify({ k: 'q"x' }))).toBe('{"k":"[redacted]"}');
    expect(makeRedactor([])("same")).toBe("same");
  });
});
