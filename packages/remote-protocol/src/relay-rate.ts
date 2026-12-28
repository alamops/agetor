/**
 * How much one connection may send through a relay (docs/specs/remote-relay-contract.md §2): 50 frames a second and 2 MB in ten seconds,
 * on average. What it did not use adds up to three seconds of frames and 2 MB, because the frames of a sender that keeps to the pace
 * arrive all at once after its network stalled, and one dropped frame ends the session. How much of a burst gets through also depends on
 * the queue, which holds 64 unacknowledged frames.
 */
import { RELAY_BURST_SECONDS } from "./constants.ts";

export class RelayRate {
  private frames: number;
  private bytes: number;
  private at: number | null = null;

  constructor(private readonly limits: { framesPerSecond: number; bytesPer10s: number }) {
    this.frames = limits.framesPerSecond * RELAY_BURST_SECONDS;
    this.bytes = limits.bytesPer10s;
  }

  /** False when the frame has to be dropped. A dropped frame uses nothing up. */
  allow(bytes: number, now: number): boolean {
    const { framesPerSecond, bytesPer10s } = this.limits;
    const passed = Math.max(0, now - (this.at ?? now));
    this.at = now;
    this.frames = Math.min(framesPerSecond * RELAY_BURST_SECONDS, this.frames + (passed * framesPerSecond) / 1000);
    this.bytes = Math.min(bytesPer10s, this.bytes + (passed * bytesPer10s) / 10_000);
    if (this.frames < 1 || this.bytes < bytes) return false;
    this.frames -= 1;
    this.bytes -= bytes;
    return true;
  }
}
