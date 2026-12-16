// Rebuild a Claude run's events from its session JSONL without holding the
// main thread (GET /runs/:id/rebuild-events; docs/architecture/core-responsiveness.md).
//
// The route used to read the whole transcript into one string and map every
// line in one synchronous pass, then keep only the newest window. On the
// owner's largest transcript (214 MB) that held the core for 1.6 s and added
// about 900 MB to the process, every time a finished Claude task was opened.
// Here the file is read in 1 MB chunks from a start offset, and the lines go
// through `replayJsonlLines`, which yields to the event loop every ~20 ms. A
// caller that only needs the newest window (`rebuildWindowFromJsonlFile`) reads
// the end of the file, and more of it only when that end did not fill the window.

import { close as closeFd, fstat as fstatFd, read as readFd } from "node:fs";
import { promisify } from "node:util";
import {
  EVENTS_REPLAY_ANCHOR_MAX_BYTES,
  EVENTS_REPLAY_ANCHOR_MAX_EVENTS,
  EVENTS_REPLAY_MAX_BYTES,
  MIN_REPLAY_EVENTS,
  type RunEvent,
} from "../shared/types.ts";
import { replayJsonlLines } from "./claude-session-tailer.ts";
import type { JsonlReplayLine } from "./claude-transcript.ts";
import { isHiddenContinuationUserText } from "./db-async.ts";
import { openReadNoFollow } from "./no-follow.ts";

const readFdAsync = promisify(readFd);
const closeFdAsync = promisify(closeFd);
const fstatFdAsync = promisify(fstatFd);

/** How much of the end of a transcript the windowed rebuild reads first. The
 *  window it returns is at most `EVENTS_REPLAY_MAX_BYTES` (4 MB), or up to
 *  `EVENTS_REPLAY_ANCHOR_MAX_BYTES` (16 MB) when extended back to the last user
 *  message; a JSONL line carries more than the event mapped from it (tool
 *  results are stored twice), so twice the largest window is read. Lines whose
 *  bytes are mostly not mapped at all (pasted images, whole-file tool results)
 *  can still leave the window short: then the tail is doubled and read again. */
export const REBUILD_TAIL_MAX_BYTES = 32 * 1024 * 1024;

/** One read from the file. */
export const REBUILD_READ_CHUNK_BYTES = 1024 * 1024;

export interface JsonlRebuildResult {
  /** Byte offset of the first line that was mapped: 0 when the whole file was
   *  read, otherwise the start of the first complete line inside the tail. */
  startOffset: number;
  /** The file's size when it was opened; nothing past it is read. */
  size: number;
}

type ChunkHandler = (stream: RunEvent["stream"], data: string, lineUuid?: string) => void;

/**
 * Map the transcript at `path` to events, from `size - maxTailBytes` (moved
 * forward to the next line start) to the size the file had when it was opened.
 * Opens no-follow (an agent can swap its transcript for a symlink), refuses a
 * non-regular file, and yields between ~20 ms slices of mapping work.
 */
export async function rebuildEventsFromJsonlFile(
  path: string,
  onChunk: ChunkHandler,
  opts: { maxTailBytes?: number; sliceMs?: number; chunkBytes?: number } = {},
): Promise<JsonlRebuildResult> {
  const fd = openReadNoFollow(path);
  try {
    const size = (await fstatFdAsync(fd)).size;
    const maxTail = opts.maxTailBytes ?? Number.POSITIVE_INFINITY;
    const chunkBytes = Math.max(1, opts.chunkBytes ?? REBUILD_READ_CHUNK_BYTES);
    let pos = size > maxTail ? size - maxTail : 0;
    let startOffset = pos;
    let carry: Buffer = Buffer.alloc(0);
    // Starting inside the file means starting inside a line: drop everything
    // up to and including the first newline at or after `pos`.
    let skipPartial = pos > 0;
    const queued: JsonlReplayLine[] = [];
    let cursor = 0;

    async function fill(): Promise<boolean> {
      queued.length = 0;
      cursor = 0;
      while (queued.length === 0) {
        if (pos >= size) {
          if (carry.length > 0 && !skipPartial) {
            queued.push({ line: carry.toString("utf8"), bytes: carry.length });
            carry = Buffer.alloc(0);
            return true;
          }
          if (skipPartial) startOffset = size; // the tail sat inside one line
          return false;
        }
        const want = Math.min(chunkBytes, size - pos);
        const buf = Buffer.alloc(want);
        let got = 0;
        while (got < want) {
          const { bytesRead } = await readFdAsync(fd, buf, got, want - got, pos + got);
          if (bytesRead <= 0) break; // truncated under us: stop at what we have
          got += bytesRead;
        }
        if (got === 0) {
          pos = size;
          continue;
        }
        pos += got;
        let data = carry.length > 0 ? Buffer.concat([carry, buf.subarray(0, got)]) : buf.subarray(0, got);
        let from = 0;
        if (skipPartial) {
          const nl = data.indexOf(0x0a);
          if (nl < 0) {
            carry = Buffer.alloc(0);
            startOffset = pos;
            continue;
          }
          startOffset = pos - data.length + nl + 1;
          from = nl + 1;
          skipPartial = false;
        }
        for (;;) {
          const nl = data.indexOf(0x0a, from);
          if (nl < 0) break;
          const slice = data.subarray(from, nl);
          queued.push({ line: slice.toString("utf8"), bytes: slice.length + 1 });
          from = nl + 1;
        }
        carry = from < data.length ? Buffer.from(data.subarray(from)) : Buffer.alloc(0);
        data = Buffer.alloc(0);
      }
      return true;
    }

    let inflight: Promise<JsonlReplayLine | null> | null = null;
    const pull = (): JsonlReplayLine | null | Promise<JsonlReplayLine | null> => {
      if (cursor < queued.length) return queued[cursor++]!;
      inflight ??= fill()
        .then((more) => (more ? queued[cursor++]! : null))
        .finally(() => { inflight = null; });
      return inflight;
    };
    await replayJsonlLines(pull, onChunk, { sliceMs: opts.sliceMs });
    return { startOffset, size };
  } finally {
    await closeFdAsync(fd).catch(() => undefined);
  }
}

/**
 * The newest events of the transcript at `path`: enough of them for a window of
 * `limit` events or `EVENTS_REPLAY_MAX_BYTES`, with the last user message the
 * renderers show among them, read from as little of the end of the file as that
 * takes. The tail starts at `REBUILD_TAIL_MAX_BYTES` and doubles until the
 * window is full or the whole file was read, so the total read is at most about
 * twice the file. `restart` runs before each further read: the caller drops the
 * events it collected, which the longer tail maps again.
 */
export async function rebuildWindowFromJsonlFile(
  path: string,
  onChunk: ChunkHandler,
  restart: () => void,
  opts: { limit: number; tailBytes?: number; sliceMs?: number; chunkBytes?: number },
): Promise<JsonlRebuildResult> {
  for (let maxTailBytes = opts.tailBytes ?? REBUILD_TAIL_MAX_BYTES; ; maxTailBytes *= 2) {
    let count = 0;
    let bytes = 0;
    let sawUser = false;
    const result = await rebuildEventsFromJsonlFile(path, (stream, data, lineUuid) => {
      count++;
      bytes += Buffer.byteLength(data, "utf8");
      if (stream === "user" && !sawUser) sawUser = !isHiddenContinuationUserText(data);
      onChunk(stream, data, lineUuid);
    }, { maxTailBytes, sliceMs: opts.sliceMs, chunkBytes: opts.chunkBytes });
    if (result.startOffset === 0) return result;
    const windowFull = count >= opts.limit || (bytes >= EVENTS_REPLAY_MAX_BYTES && count >= MIN_REPLAY_EVENTS);
    // Past either ceiling the window is not extended back to a user message
    // further up (`resolveAnchoredMinId`), so there is no reason to look for it.
    const anchorSettled = sawUser || count > EVENTS_REPLAY_ANCHOR_MAX_EVENTS || bytes > EVENTS_REPLAY_ANCHOR_MAX_BYTES;
    if (windowFull && anchorSettled) return result;
    restart();
  }
}
