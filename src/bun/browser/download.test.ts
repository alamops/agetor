// A Chrome is fetched, checked and unpacked, from a server on this computer.

import { afterAll, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { rmTestDataDir, snapshotTestEnv } from "../test-data-dir.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR"]);
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-download-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
const SCRATCH = mkdtempSync(path.join(tmpdir(), "agetor-unzip-"));
afterAll(async () => {
  restoreEnv();
  await rm(SCRATCH, { recursive: true, force: true });
  rmTestDataDir(DATA_DIR);
});

type File = [name: string, body: string, mode?: number];
const LINK = 0o120777;

function zip(files: File[]): Buffer {
  const parts: Buffer[] = [];
  const list: Buffer[] = [];
  let at = 0;
  for (const [i, [name, body, mode = 0o100644]] of files.entries()) {
    const raw = Buffer.from(body);
    const packed = i % 2 ? raw : deflateRawSync(raw);
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(i % 2 ? 0 : 8, 4);
    fields.writeUInt32LE(crc32(raw), 10);
    fields.writeUInt32LE(packed.length, 14);
    fields.writeUInt32LE(raw.length, 18);
    fields.writeUInt16LE(Buffer.byteLength(name), 22);
    const head = Buffer.concat([Buffer.from("PK\x03\x04"), fields, Buffer.from(name)]);
    // The list has the same fields, one after its own version, and then where the entry is.
    const entry = Buffer.alloc(46);
    entry.write("PK\x01\x02", 0, "latin1");
    fields.copy(entry, 6);
    entry.writeUInt32LE((mode << 16) >>> 0, 38);
    entry.writeUInt32LE(at, 42);
    list.push(entry, Buffer.from(name));
    parts.push(head, packed);
    at += head.length + packed.length;
  }
  const names = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", 0, "latin1");
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(names.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, names, end]);
}

test("unzip keeps folders, executables and links, and stays in its folder", async () => {
  const { unzip } = await import("./unzip.ts");
  const file = path.join(SCRATCH, "a.zip");
  writeFileSync(file, zip([["a/", "", 0o040755], ["a/run", "#!/bin/sh\n", 0o100755], ["a/long.txt", "x".repeat(300_000)], ["a/empty", ""], ...(process.platform === "win32" ? [] : [["a/link", "run", LINK] as File])]));
  const to = path.join(SCRATCH, "a");
  await unzip(file, to);
  expect(readFileSync(path.join(to, "a", "long.txt"), "utf8")).toHaveLength(300_000);
  expect(readFileSync(path.join(to, "a", "empty"), "utf8")).toBe("");
  if (process.platform !== "win32") {
    expect(lstatSync(path.join(to, "a", "run")).mode & 0o777).toBe(0o755);
    expect(readlinkSync(path.join(to, "a", "link"))).toBe("run");
  }
  for (const [name, body, mode] of [["../out", "x"], ["b/link", "../../out", LINK], ["b/link", "/etc", LINK]] as File[]) {
    writeFileSync(file, zip([[name, body, mode]]));
    await expect(unzip(file, path.join(SCRATCH, "b"))).rejects.toThrow("out of its folder");
  }
  writeFileSync(file, "this is a page and no zip file at all");
  await expect(unzip(file, path.join(SCRATCH, "c"))).rejects.toThrow("not a zip file");
});

test("a download is checked, noted and offered again when it is old", async () => {
  const { downloadBrowser, downloadedBrowser, downloadState, platformName } = await import("./download.ts");
  // Another test file's, when that one was first to load it.
  const { dataDir } = await import("../db-path.ts");
  const home = path.join(dataDir, "browser", "chrome");
  const platform = platformName(process.platform, process.arch)!;
  const inside = process.platform === "darwin" ? "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" : process.platform === "win32" ? "chrome.exe" : "chrome";
  const body = zip([[`chrome-${platform}/${inside}`, "the browser", 0o100755]]);
  let md5 = "bm90IGl0";
  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    fetch: (req) => {
      if (req.url.endsWith("/versions.json")) return Response.json({ channels: { Stable: { version: "159.0.1.2", downloads: { chrome: [{ platform, url: `${server.url}files/chrome.zip` }] } } } });
      return new Response(new Uint8Array(body), { headers: { "x-goog-hash": `crc32c=AAAAAA==,md5=${md5}` } });
    },
  });
  try {
    const from = { versions: `${server.url}versions.json`, from: `${server.url}files/` };
    expect(downloadState(true)).toEqual({ offer: "missing", progress: null, failed: null });
    expect(downloadState(false).offer).toBeNull();

    expect(await downloadBrowser(() => {}, from)).toBe(false);
    expect(downloadState(true)).toMatchObject({ offer: "missing", failed: "Chrome could not be downloaded: it did not come whole" });
    expect(await downloadBrowser(() => {}, { ...from, from: "https://elsewhere.example/" })).toBe(false);

    md5 = new Bun.CryptoHasher("md5").update(body).digest("base64");
    const seen: (number | undefined)[] = [];
    const work = downloadBrowser(() => void seen.push(downloadState(true).progress?.total), from);
    expect(await downloadBrowser(() => {}, from)).toBe(false);
    expect(await work).toBe(true);
    expect(seen).toContain(body.length);
    expect(readFileSync(downloadedBrowser()!.bin, "utf8")).toBe("the browser");
    expect(downloadState(true)).toEqual({ offer: null, progress: null, failed: null });
    expect(existsSync(path.join(home, "download.zip"))).toBe(false);

    const note = path.join(home, "current.json");
    writeFileSync(note, JSON.stringify({ ...JSON.parse(readFileSync(note, "utf8")), at: Date.now() - 60 * 86_400_000 }));
    expect(downloadState(true).offer).toBe("old");
    // The one that is there may be running: it stays, and counts as new again.
    expect(await downloadBrowser(() => {}, from)).toBe(true);
    expect(downloadState(true).offer).toBeNull();
    mkdirSync(path.join(home, "158.0.0.1"));
    const { clearOldDownloads } = await import("./download.ts");
    await clearOldDownloads();
    expect(existsSync(path.join(home, "158.0.0.1"))).toBe(false);
    expect(downloadedBrowser()).not.toBeNull();
  } finally {
    void server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
});

test("a system that lets no downloaded Chrome start gets none", async () => {
  const { keepsDownloadsOut } = await import("./find.ts");
  const setting = path.join(SCRATCH, "restricted");
  expect(keepsDownloadsOut(setting)).toBe(false);
  writeFileSync(setting, "0\n");
  expect(keepsDownloadsOut(setting)).toBe(false);
  writeFileSync(setting, "1\n");
  // Root may do it anyway.
  expect(keepsDownloadsOut(setting)).toBe(process.getuid?.() !== 0);
});

test("a video that was still being made when its task was deleted is gone too", async () => {
  const { dropShots, shotsFolder, unlessGone } = await import("./agent-access.ts");
  const film = Promise.withResolvers<string>();
  const made = unlessGone("deleted", film.promise);
  await dropShots("deleted");
  mkdirSync(shotsFolder("deleted"), { recursive: true });
  film.resolve("clip.mp4");
  expect(await made).toBe("clip.mp4");
  expect(existsSync(shotsFolder("deleted"))).toBe(false);
});
