import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { forEachHostRecord, forEachHostRecordAsync, openHostLog, readHostLog, seqOfLine } from "./log.ts";

const root = mkdtempSync(path.join(tmpdir(), "alog-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const file = () => path.join(root, `l${(n += 1)}.log`);

describe("host log writer", () => {
  test("records get consecutive seq from 1 and the clock's time, and the file is 0600 NDJSON", () => {
    const p = file();
    let t = 1000;
    const log = openHostLog(p, { now: () => (t += 1) });
    expect(log.lastSeq).toBe(0);
    const a = log.append({ k: "starting" });
    const b = log.append({ k: "out", line: 'two "quoted"\nlines' });
    expect([a.seq, a.at, b.seq, b.at]).toEqual([1, 1001, 2, 1002]);
    log.close();
    const text = readFileSync(p, "utf8");
    expect(text.split("\n")).toHaveLength(3); // two lines and the empty tail
    expect(JSON.parse(text.split("\n")[1]!)).toEqual({ seq: 2, at: 1002, k: "out", line: 'two "quoted"\nlines' });
    if (process.platform !== "win32") expect(statSync(p).mode & 0o777).toBe(0o600);
    expect(readHostLog(p).records.map((r) => r.k)).toEqual(["starting", "out"]);
  });

  test("N5: a line only partly written (a full disk) is cut off, so the next record is not glued to it", () => {
    const p = file();
    let failNext = false;
    const log = openHostLog(p, {
      write: (fd, buf, off, len) => {
        if (!failNext) return writeSync(fd, buf, off, len);
        failNext = false;
        writeSync(fd, buf, off, Math.min(7, len)); // a few bytes land, then the disk is full
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      },
    });
    log.append({ k: "starting" });
    failNext = true;
    expect(() => log.append({ k: "out", line: "this one is torn" })).toThrow("ENOSPC");
    const exit = log.append({ k: "exit", code: 0, signal: null });
    log.close();
    expect(exit.seq).toBe(2); // the failed append took no sequence number
    expect(readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).k)).toEqual(["starting", "exit"]);
    expect(readHostLog(p).records.map((r) => r.k)).toEqual(["starting", "exit"]);
    expect(log.size).toBe(statSync(p).size);
  });

  test("a record is saved before it is sent: when a listener runs, its line is already in the file", () => {
    const p = file();
    const log = openHostLog(p);
    const seen: Array<{ seq: number; inFile: boolean; sizeOk: boolean }> = [];
    log.onAppend((rec, line, end) => {
      const onDisk = readFileSync(p, "utf8");
      seen.push({ seq: rec.seq, inFile: onDisk.includes(line), sizeOk: end === Buffer.byteLength(onDisk) });
    });
    log.append({ k: "starting" });
    log.append({ k: "out", line: "x" });
    expect(seen).toEqual([
      { seq: 1, inFile: true, sizeOk: true },
      { seq: 2, inFile: true, sizeOk: true },
    ]);
    log.close();
  });

  test("a closed log refuses to append, and nothing is sent for it", () => {
    const p = file();
    const log = openHostLog(p);
    let calls = 0;
    log.onAppend(() => (calls += 1));
    log.append({ k: "starting" });
    log.close();
    expect(() => log.append({ k: "starting" })).toThrow(/closed/);
    expect(calls).toBe(1);
  });

  test("a log that already has records goes on from its last seq, and a torn tail is cut off first", () => {
    const p = file();
    const first = openHostLog(p);
    for (let i = 0; i < 300; i += 1) first.append({ k: "out", line: `l${i}` });
    first.close();
    appendFileSync(p, '{"seq":301,"at":1,"k":"out","line":"cut o');
    const log = openHostLog(p);
    expect(log.lastSeq).toBe(300);
    const r = log.append({ k: "exit", code: 0, signal: null });
    expect(r.seq).toBe(301);
    log.close();
    const read = readHostLog(p);
    expect(read.torn).toBe(false);
    expect(read.corrupt).toBe(0);
    expect(read.records).toHaveLength(301);
    expect(read.records.at(-1)).toMatchObject({ seq: 301, k: "exit" });
  });

  // Windows refuses `ftruncate` on the append descriptor (EPERM), so there the cut goes through a second descriptor. That path runs
  // here too, with the platform pinned: a torn tail on open and a torn append are both cut, and the next record lands after them.
  test("the Windows cut (a second descriptor, not the append one) cuts a torn tail on open and a torn append", () => {
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const p = file();
      const first = openHostLog(p);
      first.append({ k: "starting" });
      first.close();
      appendFileSync(p, '{"seq":2,"at":1,"k":"out","line":"cut o');
      let failNext = false;
      const log = openHostLog(p, {
        write: (fd, buf, off, len) => {
          if (!failNext) return writeSync(fd, buf, off, len);
          failNext = false;
          writeSync(fd, buf, off, Math.min(7, len));
          throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        },
      });
      expect(log.lastSeq).toBe(1);
      expect(log.size).toBe(statSync(p).size); // the torn tail is gone
      failNext = true;
      expect(() => log.append({ k: "out", line: "torn" })).toThrow("ENOSPC");
      const exit = log.append({ k: "exit", code: 0, signal: null });
      log.close();
      expect(exit.seq).toBe(2);
      expect(readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).k)).toEqual(["starting", "exit"]);
      expect(log.size).toBe(statSync(p).size);
    } finally {
      Object.defineProperty(process, "platform", real);
    }
  });

  test("locate points at or before the record after afterSeq, across the sparse index", () => {
    const p = file();
    const log = openHostLog(p);
    for (let i = 0; i < 1000; i += 1) log.append({ k: "out", line: `line ${i}` });
    const reader = log.reader();
    for (const after of [0, 1, 127, 128, 129, 500, 999]) {
      const from = log.locate(after);
      expect(from.seq).toBeLessThanOrEqual(after + 1);
      let off = from.offset;
      let first = -1;
      while (first < 0) {
        const batch = reader.readLines(off, 4096);
        expect(batch).not.toBeNull();
        for (const line of batch!.data.toString().split("\n").filter(Boolean)) {
          const seq = (JSON.parse(line) as { seq: number }).seq;
          if (seq > after) {
            first = seq;
            break;
          }
        }
        off = batch!.next;
      }
      expect(first).toBe(after + 1);
    }
    expect(log.locate(1000)).toEqual({ offset: log.size, seq: 1001 });
    expect(log.locate(5000)).toEqual({ offset: log.size, seq: 1001 });
    reader.close();
    log.close();
  });

  test("the reader returns a line longer than its batch whole, and nothing at the end", () => {
    const p = file();
    const log = openHostLog(p);
    log.append({ k: "out", line: "a".repeat(100_000) });
    const reader = log.reader();
    const b = reader.readLines(0, 1024)!;
    expect(b.data.length).toBe(log.size);
    expect(b.data.at(-1)).toBe(0x0a);
    expect(seqOfLine(b.data)).toBe(1);
    expect(reader.readLines(b.next)).toBeNull();
    reader.close();
    log.close();
  });

  test("seqOfLine reads the number without parsing and refuses a line that doesn't start with seq", () => {
    expect(seqOfLine(Buffer.from('{"seq":12345,"at":1}'))).toBe(12345);
    expect(seqOfLine(Buffer.from('{"at":1,"seq":2}'))).toBe(-1);
    expect(seqOfLine(Buffer.from('{"seq":,"at":1}'))).toBe(-1);
  });
});

describe("host log reader (the core's side)", () => {
  test("a torn last line is dropped on read, and only the last", () => {
    const p = file();
    const log = openHostLog(p);
    log.append({ k: "starting" });
    log.append({ k: "out", line: "whole" });
    log.close();
    appendFileSync(p, '{"seq":3,"at":5,"k":"out","line":"half of a li');
    const r = readHostLog(p);
    expect(r.torn).toBe(true);
    expect(r.records.map((x) => x.seq)).toEqual([1, 2]);
    // a torn line that happens to be valid JSON (no newline yet) is dropped too
    appendFileSync(p, 'ne"}');
    const r2 = readHostLog(p);
    expect(r2.torn).toBe(true);
    expect(r2.records).toHaveLength(2);
  });

  test("a complete line that isn't a record is skipped and counted, not thrown", () => {
    const p = file();
    const log = openHostLog(p);
    log.append({ k: "starting" });
    log.close();
    appendFileSync(p, 'garbage\n{"seq":"x"}\n{"seq":2,"at":1,"k":"out","line":"ok"}\n');
    const r = readHostLog(p);
    expect(r.corrupt).toBe(2);
    expect(r.records.map((x) => x.seq)).toEqual([1, 2]);
  });

  test("afterSeq returns only later records, and forEach streams them", () => {
    const p = file();
    const log = openHostLog(p);
    for (let i = 0; i < 10; i += 1) log.append({ k: "out", line: `${i}` });
    log.close();
    expect(readHostLog(p, { afterSeq: 7 }).records.map((r) => r.seq)).toEqual([8, 9, 10]);
    const got: number[] = [];
    const res = forEachHostRecord(p, (r) => got.push(r.seq), { afterSeq: 8 });
    expect(got).toEqual([9, 10]);
    expect(res.lastSeq).toBe(10);
  });

  test("a symlink in place of the log is refused (no-follow)", () => {
    const real = file();
    writeFileSync(real, '{"seq":1,"at":1,"k":"starting"}\n', { mode: 0o600 });
    const link = file();
    symlinkSync(real, link);
    expect(() => readHostLog(link)).toThrow(/ELOOP|symbolic|Too many/i);
  });

  test.skipIf(process.platform === "win32")("a log others can read is refused, unless the check is skipped", () => {
    const p = file();
    writeFileSync(p, '{"seq":1,"at":1,"k":"starting"}\n', { mode: 0o600 });
    chmodSync(p, 0o644);
    expect(() => readHostLog(p)).toThrow(/mode 644/);
    expect(readHostLog(p, { skipOwnerCheck: true }).records).toHaveLength(1);
  });

  test("a missing log throws ENOENT and a directory is refused", () => {
    expect(() => readHostLog(path.join(root, "nope.log"))).toThrow(/ENOENT/);
    expect(() => readHostLog(root)).toThrow();
  });

  test("a 32 MB line is written and read back whole", () => {
    const p = file();
    const log = openHostLog(p);
    log.append({ k: "out", line: "q".repeat(32 * 1024 * 1024) });
    log.append({ k: "exit", code: 0, signal: null });
    log.close();
    const r = readHostLog(p);
    expect(r.records).toHaveLength(2);
    expect((r.records[0] as { line: string }).line.length).toBe(32 * 1024 * 1024);
    // What counts is what comes back: a busy Windows runner took over 7 seconds for it.
  }, 30_000);
});

describe("reading the tail of a big log (core side, 20 ms slices)", () => {
  /** A log of `n` records; line 3 is cut short after its seq so it can't be parsed, and the last line is torn. */
  function bigLog(n: number): string {
    const p = file();
    const lines: string[] = [];
    for (let i = 1; i <= n; i += 1) lines.push(i === 3 ? '{"seq":3,"at":3,"k":"out","line":' : JSON.stringify({ seq: i, at: i, k: "out", line: `line ${i}` }));
    writeFileSync(p, `${lines.join("\n")}\n{"seq":${n + 1},"at":1,"k":"ou`, { mode: 0o600 });
    return p;
  }

  test("records at or below afterSeq are skipped without being parsed (a broken line there is not even counted)", () => {
    const p = bigLog(10);
    const r = forEachHostRecord(p, () => {}, { afterSeq: 5 });
    expect(r.corrupt).toBe(0); // line 3 is below the start: never parsed
    expect(r.torn).toBe(true);
    expect(r.lastSeq).toBe(10);
    expect(readHostLog(p, { afterSeq: 5 }).records.map((x) => x.seq)).toEqual([6, 7, 8, 9, 10]);
    expect(forEachHostRecord(p, () => {}, { afterSeq: 0 }).corrupt).toBe(1); // from the start it is parsed, and found broken
  });

  test("the async reader gives the same records, order, torn and corrupt counts as the sync one", async () => {
    const p = bigLog(300);
    for (const afterSeq of [0, 2, 150, 300]) {
      const sync: number[] = [];
      const a = forEachHostRecord(p, (r) => sync.push(r.seq), { afterSeq });
      const async: number[] = [];
      const b = await forEachHostRecordAsync(p, (r) => async.push(r.seq), { afterSeq });
      expect(async).toEqual(sync);
      expect(b).toEqual(a);
    }
  });

  test("it yields to the event loop about every slice, even when the listener is slow; a sync read never does", async () => {
    const p = file();
    const log = openHostLog(p);
    for (let i = 0; i < 400; i += 1) log.append({ k: "out", line: `line ${i}` });
    log.close();
    const busy = (ms: number): void => {
      const end = performance.now() + ms;
      while (performance.now() < end) {
        /* a listener that takes its time */
      }
    };
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 1);
    let longest = 0;
    let last = performance.now();
    let got = 0;
    try {
      await forEachHostRecordAsync(
        p,
        () => {
          busy(1); // 400 records: 400 ms of listener work
          got += 1;
          const now = performance.now();
          // a slice is never much longer than 20 ms: the time since the previous record includes any yield
          longest = Math.max(longest, now - last);
          last = now;
        },
        { sliceMs: 20 },
      );
    } finally {
      clearInterval(timer);
    }
    expect(got).toBe(400);
    expect(ticks).toBeGreaterThanOrEqual(5); // the loop ran while the log was read
    let syncTicks = 0;
    const timer2 = setInterval(() => {
      syncTicks += 1;
    }, 1);
    forEachHostRecord(p, () => busy(1));
    clearInterval(timer2);
    expect(syncTicks).toBe(0); // positive control: the sync reader holds the loop for the whole 400 ms
    expect(longest).toBeLessThan(200);
  });

  test("cancelled() stops the read between lines", async () => {
    const p = bigLog(50);
    const seen: number[] = [];
    await forEachHostRecordAsync(p, (r) => seen.push(r.seq), { cancelled: () => seen.length >= 4 });
    expect(seen).toHaveLength(4);
  });

  test("the async reader refuses a link and a file others can read, like the sync one", async () => {
    const real = file();
    writeFileSync(real, '{"seq":1,"at":1,"k":"starting"}\n', { mode: 0o600 });
    const link = file();
    symlinkSync(real, link);
    await expect(forEachHostRecordAsync(link, () => {})).rejects.toThrow(/ELOOP|symbolic|Too many/i);
    if (process.platform !== "win32") {
      chmodSync(real, 0o644);
      await expect(forEachHostRecordAsync(real, () => {})).rejects.toThrow(/mode 644/);
    }
  });
});
