import { describe, expect, test } from "bun:test";
import { RELAY_BYTES_PER_10S, RELAY_FRAMES_PER_SECOND } from "./constants.ts";
import { RelayRate } from "./relay-rate.ts";

const rate = () => new RelayRate({ framesPerSecond: RELAY_FRAMES_PER_SECOND, bytesPer10s: RELAY_BYTES_PER_10S });

describe("what one connection may send", () => {
  test("a sender at 45 frames a second stays under the limit when its network stalls for three seconds", () => {
    const r = rate();
    const arrivals = Array.from({ length: 45 * 20 }, (_, i) => {
      const sentAt = (i * 1000) / 45;
      return sentAt >= 5000 && sentAt < 8000 ? 8000 : sentAt;
    });
    expect(arrivals.filter((at) => !r.allow(1000, at))).toEqual([]);
  });

  test("a flood gets three seconds of frames through, then 50 a second", () => {
    const r = rate();
    let passed = 0;
    for (let ms = 0; ms < 10_000; ms++) for (let i = 0; i < 5; i++) if (r.allow(1, ms)) passed++;
    expect(passed).toBeGreaterThanOrEqual(649);
    expect(passed).toBeLessThanOrEqual(650);
  });

  test("small frames in between do not make room for more bytes", () => {
    const r = rate();
    const large = 60 * 1024;
    let bytes = 0;
    for (let ms = 0; ms < 10_000; ms += 10) for (const size of [large, 1, 1, 1]) if (r.allow(size, ms)) bytes += size;
    expect(bytes).toBeGreaterThan(RELAY_BYTES_PER_10S);
    expect(bytes).toBeLessThanOrEqual(2 * RELAY_BYTES_PER_10S);
  });

  test("a clock that is set back takes nothing away and gives nothing", () => {
    const r = rate();
    for (let i = 0; i < 150; i++) expect(r.allow(1, 10_000)).toBe(true);
    expect(r.allow(1, 5000)).toBe(false);
    expect(r.allow(1, 5020)).toBe(true);
  });
});
