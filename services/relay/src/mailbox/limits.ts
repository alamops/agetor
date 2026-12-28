/** The relay's limits (docs/specs/remote-relay-contract.md §2). A deployment may override any of them (`LIMITS`, a JSON object). */
import {
  MAX_RELAY_FRAME_BYTES,
  RELAY_BYTES_PER_10S,
  RELAY_FRAMES_PER_SECOND,
  RELAY_IDLE_CLOSE_MS,
  RELAY_QUEUE_BYTES,
  RELAY_QUEUE_FRAMES,
  RELAY_RETENTION_MS,
} from "../../../../packages/remote-protocol/src/constants.ts";

export interface RelayLimits {
  /** A larger frame closes the connection. */
  maxFrameBytes: number;
  /** Per mailbox and side; one more frame is answered `full`. */
  queueFrames: number;
  queueBytes: number;
  /** How long a frame waits for its side. */
  retentionMs: number;
  /** Per connection; frames over either are dropped. */
  framesPerSecond: number;
  bytesPer10s: number;
  /** Per mailbox, both ways together; a frame over it is answered `full`. */
  mailboxBytes: number;
  /** A connection without a frame for this long is closed. */
  idleCloseMs: number;
  /** How long a frame sent to a connected side may wait for its acknowledgement in memory before it is stored. */
  storeAfterMs: number;
}

export const DEFAULT_LIMITS: RelayLimits = {
  maxFrameBytes: MAX_RELAY_FRAME_BYTES,
  queueFrames: RELAY_QUEUE_FRAMES,
  queueBytes: RELAY_QUEUE_BYTES,
  retentionMs: RELAY_RETENTION_MS,
  framesPerSecond: RELAY_FRAMES_PER_SECOND,
  bytesPer10s: RELAY_BYTES_PER_10S,
  mailboxBytes: 1024 ** 3,
  idleCloseMs: RELAY_IDLE_CLOSE_MS,
  storeAfterMs: 2000,
};

/** Throws on anything that is not a known limit with a positive whole number: a typing mistake must fail the deploy, not lift a limit. */
export function parseLimits(json: string | undefined): RelayLimits {
  if (!json) return DEFAULT_LIMITS;
  const given: unknown = JSON.parse(json);
  if (typeof given !== "object" || given === null || Array.isArray(given)) throw new Error("LIMITS must be a JSON object");
  for (const [name, value] of Object.entries(given)) {
    if (!Object.hasOwn(DEFAULT_LIMITS, name)) throw new Error(`LIMITS has an unknown limit: ${name}`);
    if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`LIMITS.${name} must be a positive whole number`);
  }
  return { ...DEFAULT_LIMITS, ...given };
}
