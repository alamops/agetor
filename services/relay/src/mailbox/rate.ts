import type { RelayLimits } from "./limits.ts";

/** What one connection sent in the last ten seconds. A dropped frame counts too, so sending faster never gets more through. */
export class RateWindow {
  private readonly recent: Array<{ at: number; bytes: number }> = [];

  constructor(private readonly limits: Pick<RelayLimits, "framesPerSecond" | "bytesPer10s">) {}

  allow(bytes: number, now: number): boolean {
    this.recent.push({ at: now, bytes });
    while (now - this.recent[0]!.at > 10_000) this.recent.shift();
    let inTenSeconds = 0;
    let inOneSecond = 0;
    for (const f of this.recent) {
      inTenSeconds += f.bytes;
      if (now - f.at <= 1000) inOneSecond++;
    }
    // A flood must not grow the window without end; what is dropped here is over the limit either way.
    if (this.recent.length > this.limits.framesPerSecond * 10) this.recent.shift();
    return inOneSecond <= this.limits.framesPerSecond && inTenSeconds <= this.limits.bytesPer10s;
  }
}
