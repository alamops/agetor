// A zip file onto the disk, one entry after the other and off the main
// thread: links and executables stay what they are, which a browser needs.

import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, symlink } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createInflateRaw } from "node:zlib";

const END = 0x06054b50;
const ENTRY = 0x02014b50;
const LINK = 0o120000;

interface Entry {
  name: string;
  mode: number;
  stored: boolean;
  packed: number;
  /** Where its own header is. */
  at: number;
}

async function entriesOf(file: string): Promise<Entry[]> {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const read = async (at: number, length: number) => (await handle.read(Buffer.alloc(length), 0, length, at)).buffer;
    const tail = await read(Math.max(0, size - 65_557), Math.min(size, 65_557));
    let end = tail.length - 22;
    while (end >= 0 && tail.readUInt32LE(end) !== END) end--;
    if (end < 0) throw new Error("it is not a zip file");
    const list = await read(tail.readUInt32LE(end + 16), tail.readUInt32LE(end + 12));
    const out: Entry[] = [];
    for (let p = 0; p < list.length; ) {
      if (list.readUInt32LE(p) !== ENTRY) throw new Error("the zip file is damaged");
      const [name, extra, comment] = [list.readUInt16LE(p + 28), list.readUInt16LE(p + 30), list.readUInt16LE(p + 32)];
      out.push({
        name: list.toString("utf8", p + 46, p + 46 + name),
        mode: list.readUInt32LE(p + 38) >>> 16,
        stored: list.readUInt16LE(p + 10) === 0,
        packed: list.readUInt32LE(p + 20),
        at: list.readUInt32LE(p + 42),
      });
      p += 46 + name + extra + comment;
    }
    // The header of an entry in front of its bytes can have another length than the one in the list.
    for (const e of out) {
      const head = await read(e.at, 30);
      e.at += 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
    }
    return out;
  } finally {
    await handle.close();
  }
}

/** Unpack `file` into `dir`. Nothing lands outside of it. */
export async function unzip(file: string, dir: string): Promise<void> {
  const root = path.resolve(dir);
  const inside = (p: string): string => {
    const full = path.resolve(p);
    if (full !== root && !full.startsWith(root + path.sep)) throw new Error("the zip file reaches out of its folder");
    return full;
  };
  await mkdir(root, { recursive: true });
  const links: [target: string, at: string][] = [];
  for (const e of await entriesOf(file)) {
    const to = inside(path.join(root, e.name));
    if (e.name.endsWith("/")) {
      await mkdir(to, { recursive: true });
      continue;
    }
    await mkdir(path.dirname(to), { recursive: true });
    const from = e.packed === 0 ? [] : [createReadStream(file, { start: e.at, end: e.at + e.packed - 1 }), ...(e.stored ? [] : [createInflateRaw()])];
    if ((e.mode & 0o170000) === LINK) {
      const parts: Buffer[] = [];
      await pipeline([...from, async function (source: AsyncIterable<Buffer>) {
        for await (const part of source) parts.push(part);
      }] as never);
      links.push([Buffer.concat(parts).toString("utf8"), to]);
      continue;
    }
    const out = createWriteStream(to, { mode: e.mode & 0o777 || 0o644 });
    if (from.length) await pipeline([...from, out] as never);
    else await new Promise<void>((resolve, reject) => out.once("error", reject).end(resolve));
  }
  // Last, so that no entry is written through one.
  for (const [target, at] of links) {
    if (path.isAbsolute(target)) throw new Error("the zip file reaches out of its folder");
    inside(path.join(path.dirname(at), target));
    await symlink(target, at);
  }
}
