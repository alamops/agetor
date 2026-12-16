// POSIX-only (symlinks and temp files); Windows runs its own suites.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// `rebuildEventsFromJsonlFile` (jsonl-rebuild.ts): the rebuild-events route's
// chunked, sliced reader. It must map exactly what the one-pass
// `rebuildEventsFromJsonl` maps (whole file), start the tail on a line
// boundary, yield to the event loop, and keep the no-follow refusals.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotTestEnv } from "./test-data-dir.ts";

// The tailer imports db.ts, which opens its sqlite connection at module load: pin the data dir first.
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR"]);
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-jsonl-rebuild-"));
afterAll(restoreEnv);

const { rebuildEventsFromJsonl } = await import("./claude-session-tailer.ts");
const { rebuildEventsFromJsonlFile, rebuildWindowFromJsonlFile } = await import("./jsonl-rebuild.ts");

const dir = mkdtempSync(path.join(tmpdir(), "agetor-jsonl-rebuild-files-"));

type Ev = { stream: string; data: string };

/** A claude-shaped transcript: user prompts and assistant turns with multi-byte
 *  text, each turn closed by a turn_duration line. */
function transcript(turns: number): string[] {
  const lines: string[] = [];
  for (let i = 0; i < turns; i++) {
    lines.push(JSON.stringify({ type: "user", uuid: `u${i}`, message: { role: "user", content: `question ${i} — é ✓ 日本` } }));
    lines.push(JSON.stringify({
      type: "assistant",
      uuid: `a${i}`,
      message: { id: `msg-${i}`, role: "assistant", content: [{ type: "text", text: `answer ${i} 🙂 ${"x".repeat(i * 7)}` }], stop_reason: "end_turn" },
    }));
    lines.push(JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 10 + i }));
  }
  return lines;
}

function write(name: string, text: string): string {
  const p = path.join(dir, name);
  writeFileSync(p, text);
  return p;
}

function syncRebuild(text: string): Ev[] {
  const out: Ev[] = [];
  rebuildEventsFromJsonl(text, (stream, data) => out.push({ stream, data }));
  return out;
}

describe("rebuildEventsFromJsonlFile", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("whole file: the same events as the one-pass rebuild, across tiny chunk boundaries", async () => {
    // No trailing newline: the last line is still mapped. 7-byte chunks split
    // lines and multi-byte characters across reads.
    const text = transcript(6).join("\n");
    const p = write("whole.jsonl", text);
    const out: Ev[] = [];
    const res = await rebuildEventsFromJsonlFile(p, (stream, data) => out.push({ stream, data }), { chunkBytes: 7 });
    expect(res).toEqual({ startOffset: 0, size: Buffer.byteLength(text) });
    expect(out.length).toBeGreaterThan(0);
    expect(out).toEqual(syncRebuild(text));
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("tail: starts at the first whole line inside the tail and maps the rest exactly", async () => {
    const lines = transcript(20);
    const text = lines.join("\n") + "\n";
    const p = write("tail.jsonl", text);
    const size = Buffer.byteLength(text);
    const maxTailBytes = Math.floor(size / 3);
    const out: Ev[] = [];
    const res = await rebuildEventsFromJsonlFile(p, (stream, data) => out.push({ stream, data }), { maxTailBytes, chunkBytes: 64 });
    expect(res.size).toBe(size);
    expect(res.startOffset).toBeGreaterThanOrEqual(size - maxTailBytes);
    // The start is a line start: the byte before it is a newline.
    expect(Buffer.from(text).subarray(res.startOffset - 1, res.startOffset).toString()).toBe("\n");
    const rest = Buffer.from(text).subarray(res.startOffset).toString("utf8");
    expect(out).toEqual(syncRebuild(rest));
    // Only the end was mapped: the oldest prompt is not there.
    expect(out.some((e) => e.data.includes("question 0 "))).toBe(false);
    expect(out.some((e) => e.data.includes("question 19 "))).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a tail that begins on the newline before a line keeps that whole line", async () => {
    const lines = transcript(4);
    const text = lines.join("\n") + "\n";
    const p = write("boundary.jsonl", text);
    const size = Buffer.byteLength(text);
    // The tail's first byte is the newline that ends the previous line, so the
    // next line is whole and is the first one mapped.
    const lastLineBytes = Buffer.byteLength(lines[lines.length - 1]!) + 1;
    const res = await rebuildEventsFromJsonlFile(p, () => undefined, { maxTailBytes: lastLineBytes + 1 });
    expect(res.startOffset).toBe(size - lastLineBytes);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a tail that sits inside one long line maps nothing and reports the size as its start", async () => {
    const text = transcript(1).join("\n") + "\n" + JSON.stringify({ type: "user", uuid: "big", message: { role: "user", content: "y".repeat(5000) } });
    const p = write("one-line-tail.jsonl", text);
    const out: Ev[] = [];
    const res = await rebuildEventsFromJsonlFile(p, (stream, data) => out.push({ stream, data }), { maxTailBytes: 1000, chunkBytes: 100 });
    expect(out).toEqual([]);
    expect(res.startOffset).toBe(Buffer.byteLength(text));
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("yields to the event loop while mapping", async () => {
    const text = transcript(400).join("\n") + "\n";
    const p = write("big.jsonl", text);
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 0);
    try {
      await rebuildEventsFromJsonlFile(p, () => undefined, { sliceMs: 0, chunkBytes: 4096 });
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThan(0);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("refuses a symlink and a non-regular file with an errno code", async () => {
    const target = write("target.jsonl", transcript(1).join("\n"));
    const link = path.join(dir, "link.jsonl");
    symlinkSync(target, link);
    const sub = path.join(dir, "a-directory.jsonl");
    mkdirSync(sub);
    for (const p of [link, sub, path.join(dir, "missing.jsonl")]) {
      const err = await rebuildEventsFromJsonlFile(p, () => undefined).then(() => null, (e: NodeJS.ErrnoException) => e);
      expect(err).not.toBeNull();
      expect(typeof err!.code).toBe("string");
    }
  });
});

describe("rebuildWindowFromJsonlFile", () => {
  /** A line whose bytes are almost all in a field nothing is mapped from. */
  const unmapped = (kb: number) => JSON.stringify({ type: "file-history-snapshot", snapshot: "z".repeat(kb * 1024) });
  const windowOf = async (p: string, opts: { limit: number; tailBytes: number }) => {
    const out: Ev[] = [];
    let restarts = 0;
    const res = await rebuildWindowFromJsonlFile(p, (stream, data) => out.push({ stream, data }), () => { out.length = 0; restarts++; }, opts);
    return { out, restarts, res };
  };

  test.skipIf(AGETOR_WINDOWS_SKIP)("a tail that does not fill the window is doubled until it does, each event once", async () => {
    const lines = transcript(40);
    // 64 KB nothing is mapped from, right before the last turn: an 8 KB tail holds one turn only.
    lines.splice(lines.length - 3, 0, unmapped(64));
    const text = lines.join("\n") + "\n";
    const p = write("window-short.jsonl", text);
    const all = syncRebuild(text);
    const { out, restarts, res } = await windowOf(p, { limit: 20, tailBytes: 8 * 1024 });
    expect(restarts).toBeGreaterThan(0);
    expect(out.length).toBeGreaterThanOrEqual(20);
    expect(out).toEqual(all.slice(all.length - out.length));
    expect(res.startOffset).toBeGreaterThanOrEqual(0);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a full window with no user message in it reads further back, until one is found", async () => {
    const answers = Array.from({ length: 200 }, (_, i) => JSON.stringify({
      type: "assistant", uuid: `w${i}`,
      message: { id: `mw-${i}`, role: "assistant", content: [{ type: "text", text: `step ${i} ${"y".repeat(200)}` }], stop_reason: null },
    }));
    const text = [...transcript(30), ...answers].join("\n") + "\n";
    const p = write("window-anchor.jsonl", text);
    const { out, restarts } = await windowOf(p, { limit: 10, tailBytes: 8 * 1024 });
    expect(restarts).toBeGreaterThan(0);
    expect(out.filter((e) => e.stream === "user").at(-1)?.data).toContain("question 29");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a first tail that fills the window is read once, and a short file ends at offset 0", async () => {
    const text = transcript(60).join("\n") + "\n";
    const p = write("window-full.jsonl", text);
    const first = await windowOf(p, { limit: 5, tailBytes: 8 * 1024 });
    expect(first.restarts).toBe(0);
    expect(first.res.startOffset).toBeGreaterThan(0);
    const whole = await windowOf(p, { limit: 100_000, tailBytes: 8 * 1024 });
    expect(whole.res.startOffset).toBe(0);
    expect(whole.out).toEqual(syncRebuild(text));
  });
});
