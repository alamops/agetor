// Encoded pictures as an mp4 file: one video track, the index in front
// (docs/architecture/browser.md#videos).

export interface EncodedPicture {
  /** It can be shown without the ones before it. */
  key: boolean;
  /** When it is shown, in microseconds from the start. */
  at: number;
  data: Uint8Array;
}

export interface Encoded {
  /** As WebCodecs names it: `avc1.…` or `vp09.…`. */
  codec: string;
  /** What a player needs before the first picture. VP9 has none. */
  setup: Uint8Array;
  width: number;
  height: number;
  /** In the order they are shown. */
  pictures: EncodedPicture[];
  /** When the last one ends, in microseconds. */
  end: number;
}

/** Ticks in a second. */
const SCALE = 90_000;

const u8 = (...v: number[]) => Buffer.from(v);
const u16 = (v: number) => u8((v >> 8) & 255, v & 255);
const u32 = (v: number) => u8((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
const zeros = (n: number) => Buffer.alloc(n);
const box = (name: string, ...parts: Uint8Array[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(body.length + 8), Buffer.from(name, "latin1"), body]);
};
const full = (name: string, flags: number, ...parts: Uint8Array[]) => box(name, u32(flags), ...parts);
const table = (rows: Uint8Array[]) => Buffer.concat([u32(rows.length), ...rows]);

/** No turning and no scaling. */
const MATRIX = Buffer.concat([1 << 16, 0, 0, 0, 1 << 16, 0, 0, 0, 1 << 30].map(u32));

function sampleEntry({ codec, setup, width, height }: Encoded): Buffer {
  const common = [zeros(6), u16(1), zeros(16), u16(width), u16(height), u32(72 << 16), u32(72 << 16), zeros(4), u16(1), zeros(32), u16(24), u16(0xffff)];
  if (codec.startsWith("avc1")) return box("avc1", ...common, box("avcC", setup));
  const [, profile = 0, level = 31, depth = 8] = codec.split(".").map(Number);
  // 4:2:0, and the colors nobody named.
  return box("vp09", ...common, full("vpcC", 1 << 24, u8(profile, level, (depth << 4) | (1 << 1), 1, 1, 1), u16(0)));
}

export function mp4(video: Encoded): Buffer {
  const { pictures, width, height } = video;
  const ticks = (us: number) => Math.round((us * SCALE) / 1e6);
  const starts = [...pictures.map((p) => ticks(p.at)), ticks(video.end)];
  const length = starts.at(-1)! - starts[0]!;
  const durations = pictures.map((_, i) => Math.max(1, starts[i + 1]! - starts[i]!));
  /** Neighbors that last equally long share a row. */
  const times: [count: number, ticks: number][] = [];
  for (const d of durations) {
    const last = times.at(-1);
    if (last?.[1] === d) last[0]++;
    else times.push([1, d]);
  }
  const head = box("ftyp", Buffer.from("isom"), u32(512), Buffer.from("isomiso2avc1mp41"));
  const moov = (dataAt: number) =>
    box("moov",
      full("mvhd", 0, zeros(8), u32(SCALE), u32(length), u32(1 << 16), u16(0x0100), zeros(10), MATRIX, zeros(24), u32(2)),
      box("trak",
        full("tkhd", 3, zeros(8), u32(1), zeros(4), u32(length), zeros(16), MATRIX, u32(width << 16), u32(height << 16)),
        box("mdia",
          full("mdhd", 0, zeros(8), u32(SCALE), u32(length), u16(0x55c4), u16(0)),
          full("hdlr", 0, zeros(4), Buffer.from("vide"), zeros(12), Buffer.from("video\0")),
          box("minf",
            full("vmhd", 1, zeros(8)),
            box("dinf", full("dref", 0, table([full("url ", 1)]))),
            box("stbl",
              full("stsd", 0, table([sampleEntry(video)])),
              full("stts", 0, table(times.map(([n, d]) => Buffer.concat([u32(n), u32(d)])))),
              full("stss", 0, table(pictures.flatMap((p, i) => (p.key ? [u32(i + 1)] : [])))),
              // All of them in one piece.
              full("stsc", 0, table([Buffer.concat([u32(1), u32(pictures.length), u32(1)])])),
              full("stsz", 0, u32(0), table(pictures.map((p) => u32(p.data.length)))),
              full("stco", 0, table([u32(dataAt)])))))));
  const dataAt = head.length + moov(0).length + 8;
  return Buffer.concat([head, moov(dataAt), box("mdat", ...pictures.map((p) => p.data))]);
}

/** The boxes in one, or in a file. */
function* boxes(data: Buffer): Generator<[name: string, body: Buffer]> {
  for (let at = 0; at + 8 <= data.length; ) {
    const short = data.readUInt32BE(at);
    // A large one has its size behind its name.
    const [size, head] = short === 1 && at + 16 <= data.length ? [Number(data.readBigUInt64BE(at + 8)), 16] : [short === 0 ? data.length - at : short, 8];
    if (size < head) return;
    yield [data.toString("latin1", at + 4, at + 8), data.subarray(at + head, at + size)];
    at += size;
  }
}
const inBox = (data: Buffer, name: string): Buffer[] => [...boxes(data)].filter(([n]) => n === name).map(([, body]) => body);

/** How large and how long a video is that another program made. Null when there is nothing to see in it. */
export function mp4Facts(file: Buffer): { width: number; height: number; seconds: number } | null {
  const [moov] = inBox(file, "moov");
  const [mvhd] = moov ? inBox(moov, "mvhd") : [];
  if (!moov || !mvhd) return null;
  const [scale, length] = mvhd[0] === 1 ? [mvhd.readUInt32BE(20), Number(mvhd.readBigUInt64BE(24))] : [mvhd.readUInt32BE(12), mvhd.readUInt32BE(16)];
  for (const trak of inBox(moov, "trak")) {
    // The last of what is said of a track is its size. One that is turned is as wide as it was high.
    const [tkhd] = inBox(trak, "tkhd");
    const [a, b] = tkhd ? [tkhd.readUInt32BE(tkhd.length - 8) >>> 16, tkhd.readUInt32BE(tkhd.length - 4) >>> 16] : [0, 0];
    if (a > 0 && b > 0 && scale > 0) {
      const isTurned = tkhd!.readInt32BE(tkhd!.length - 44) === 0;
      return { width: isTurned ? b : a, height: isTurned ? a : b, seconds: Math.max(1, Math.round(length / scale)) };
    }
  }
  return null;
}
