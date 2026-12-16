import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  MAX_SOCKET_PATH_BYTES,
  defaultTransport,
  ensureHostsDir,
  ensureSocketDir,
  fallbackSocketDir,
  hostPaths,
  newHostId,
  plannedEndpoint,
  socketPathFor,
} from "./paths.ts";
import { isHostId } from "./protocol.ts";

const root = mkdtempSync(path.join(tmpdir(), "ap-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const uid = process.getuid?.() ?? 0;

describe("paths", () => {
  test("ids are 12 hex characters and every file sits in <dataDir>/hosts", () => {
    const id = newHostId();
    expect(isHostId(id)).toBe(true);
    expect(newHostId()).not.toBe(id);
    const p = hostPaths("/d", id);
    // Built with the platform's own separator: on Windows `path.join` gives `\d\hosts\…`.
    const dir = path.join("/d", "hosts");
    expect(p).toEqual({
      dir,
      launch: path.join(dir, `${id}.launch`),
      state: path.join(dir, `${id}.json`),
      cancel: path.join(dir, `${id}.cancel`),
      log: path.join(dir, `${id}.log`),
      sock: path.join(dir, `${id}.sock`),
    });
    expect(() => hostPaths("/d", "../../etc/passwd")).toThrow(/invalid host id/);
  });

  test.skipIf(process.platform === "win32")("the hosts folder is made 0700, and an existing looser one is tightened", () => {
    const d = path.join(root, "a");
    mkdirSync(path.join(d, "hosts"), { recursive: true, mode: 0o755 });
    chmodSync(path.join(d, "hosts"), 0o755);
    ensureHostsDir(d);
    expect(statSync(path.join(d, "hosts")).mode & 0o777).toBe(0o700);
  });

  test("the socket is <dataDir>/hosts/<id>.sock while that is at most 100 bytes", () => {
    const id = "0123456789ab";
    const prefix = "/d";
    const p = socketPathFor(prefix, id, 501);
    expect(p).toBe(path.join("/d", "hosts", "0123456789ab.sock"));
    // exactly 100 bytes still fits; 101 does not
    const pad = (n: number) => `/${"x".repeat(n - 1)}`;
    const at100 = pad(MAX_SOCKET_PATH_BYTES - "/hosts/0123456789ab.sock".length);
    expect(Buffer.byteLength(hostPaths(at100, id).sock)).toBe(100);
    expect(socketPathFor(at100, id, 501)).toBe(hostPaths(at100, id).sock);
    const at101 = pad(MAX_SOCKET_PATH_BYTES - "/hosts/0123456789ab.sock".length + 1);
    expect(socketPathFor(at101, id, 501)).not.toBe(hostPaths(at101, id).sock);
  });

  test("a longer one goes to /tmp/agetor-<uid>/<hash>.sock, short, stable and different per host", () => {
    const long = `/${"x".repeat(120)}`;
    const a = socketPathFor(long, "0123456789ab", 501);
    expect(path.dirname(a)).toBe(path.join("/tmp", "agetor-501"));
    expect(path.basename(a)).toMatch(/^[0-9a-f]{16}\.sock$/);
    expect(socketPathFor(long, "0123456789ab", 501)).toBe(a);
    expect(socketPathFor(long, "ba9876543210", 501)).not.toBe(a);
    expect(socketPathFor(`${long}y`, "0123456789ab", 501)).not.toBe(a);
    expect(Buffer.byteLength(a)).toBeLessThan(MAX_SOCKET_PATH_BYTES);
  });

  test.skipIf(process.platform === "win32")("the fallback folder is created 0700; a link, a wrong mode or another owner is refused", () => {
    const tmpBase = path.join(root, "tmpbase");
    mkdirSync(tmpBase);
    const long = `/${"x".repeat(120)}`;
    const sock = socketPathFor(long, "0123456789ab", uid, tmpBase);
    expect(sock.startsWith(fallbackSocketDir(uid, tmpBase))).toBe(true);
    ensureSocketDir(long, sock, uid, tmpBase);
    expect(statSync(path.dirname(sock)).mode & 0o777).toBe(0o700);
    ensureSocketDir(long, sock, uid, tmpBase); // again: fine
    // another owner
    expect(() => ensureSocketDir(long, sock, uid + 1, tmpBase)).toThrow(/unexpected socket folder|owned by/);
    const sockOther = socketPathFor(long, "0123456789ab", uid + 1, tmpBase);
    expect(() => ensureSocketDir(long, sockOther, uid + 1, tmpBase)).toThrow(/owned by uid/);
    // a looser mode
    chmodSync(path.dirname(sock), 0o755);
    expect(() => ensureSocketDir(long, sock, uid, tmpBase)).toThrow(/mode 755/);
    chmodSync(path.dirname(sock), 0o700);
    // a symlink in its place
    rmSync(path.dirname(sock), { recursive: true });
    const elsewhere = path.join(root, "elsewhere");
    mkdirSync(elsewhere, { mode: 0o700 });
    symlinkSync(elsewhere, path.dirname(sock));
    expect(() => ensureSocketDir(long, sock, uid, tmpBase)).toThrow(/not a real directory/);
  });

  test("a socket folder that is neither the hosts folder nor the fallback is refused", () => {
    expect(() => ensureSocketDir("/d", "/somewhere/else/x.sock", 501)).toThrow(/unexpected socket folder/);
  });

  test("the transport is loopback TCP on Windows and a unix socket elsewhere; tests can force either", () => {
    expect(defaultTransport()).toBe(process.platform === "win32" ? "tcp" : "unix");
    expect(defaultTransport("tcp")).toBe("tcp");
    expect(defaultTransport("unix")).toBe("unix");
    expect(plannedEndpoint("/d", "0123456789ab", 501, "tcp")).toEqual({ kind: "tcp", host: "127.0.0.1", port: 0 });
    expect(plannedEndpoint("/d", "0123456789ab", 501, "unix")).toEqual({ kind: "unix", path: path.join("/d", "hosts", "0123456789ab.sock") });
  });
});
