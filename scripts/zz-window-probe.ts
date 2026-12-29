// Temporary: what a Chrome window leaves on disk when it is asked to close.
import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { findBrowser } from "../src/bun/browser/find.ts";

const [n, delay, hogs] = process.argv.slice(2).map(Number) as [number, number, number];
const bin = findBrowser()!.bin;
const root = mkdtempSync(path.join(tmpdir(), "probe-"));
const PROFILE = ["--no-first-run", "--no-default-browser-check", "--disable-sync", "--use-mock-keychain", "--password-store=basic"];
const busy = Array.from({ length: hogs }, () => Bun.spawn(["bun", "-e", "for(;;){}"]));
function count(dir: string): string {
  const file = ["Default/Cookies", "Default/Network/Cookies"].map((f) => path.join(dir, f)).find(existsSync);
  if (!file) return "nofile";
  const copy = mkdtempSync(path.join(root, "c-"));
  try {
    for (const s of ["", "-journal", "-wal"]) if (existsSync(file + s)) cpSync(file + s, `${copy}/C${s}`);
    const db = new Database(`${copy}/C`);
    const got = db.query("select count(*) n from cookies where name = 'passed'").get() as { n: number };
    db.close();
    return String(got.n);
  } catch (e) {
    return String(e).slice(0, 50);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}
const left = (dir: string) => Bun.spawnSync(["ps", "-axo", "pid,command"]).stdout.toString().split("\n").filter((l) => l.includes(dir)).map((l) => /--utility-sub-type=(\S+)/.exec(l)?.[1] ?? /--type=(\S+)/.exec(l)?.[1] ?? l.slice(0, 90));
const tally: Record<string, number> = {};
console.log(bin);
try {
  for (let i = 0; i < n; i++) {
    const passed = Promise.withResolvers<boolean>();
    let first = 0;
    const paths: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(r) {
        const p = new URL(r.url).pathname;
        const has = /passed/.test(r.headers.get("cookie") ?? "");
        paths.push(`${p}${has ? "+" : "-"}`);
        first ||= performance.now();
        if (p === "/seen") passed.resolve(true);
        if (p !== "/") return new Response("", { status: 404 });
        const html = (b: string) => new Response(b, { headers: { "content-type": "text/html" } });
        return has ? html(`<title>Welcome</title><script>setTimeout(() => fetch("/seen"), ${delay})</script>`) : html(`<title>Check</title><script>document.cookie = "passed=yes; max-age=9999"; location.reload()</script>`);
      },
    });
    const dir = mkdtempSync(path.join(root, "u-"));
    const url = `http://localhost:${server.port}/`;
    const t0 = performance.now();
    const chrome = Bun.spawn([bin, ...PROFILE, "--disable-background-mode", `--user-data-dir=${dir}`, "--new-window", url], { stdio: ["ignore", "ignore", "ignore"], cwd: dir });
    const seen = await Promise.race([passed.promise, Bun.sleep(30_000).then(() => false)]);
    const before = count(dir);
    const t1 = performance.now();
    chrome.kill("SIGTERM");
    await chrome.exited;
    const ms = Math.round(performance.now() - t1);
    const at = count(dir);
    const rest = left(dir);
    await Bun.sleep(300);
    const soon = count(dir);
    await Bun.sleep(2000);
    const later = count(dir);
    paths.length = 0;
    const again = Bun.spawn([bin, ...PROFILE, "--headless=new", `--user-data-dir=${dir}`, "--dump-dom", url], { stdio: ["ignore", "ignore", "ignore"], cwd: dir });
    const ended = await Promise.race([again.exited, Bun.sleep(20_000)]);
    if (ended === undefined) again.kill(9);
    const key = `code=${chrome.exitCode ?? chrome.signalCode} seen=${seen} before=${before} atExit=${at} +0.3s=${soon} +2.3s=${later} next=${paths[0]}`;
    tally[key] = (tally[key] ?? 0) + 1;
    console.log(i, `start ${Math.round(first - t0)}ms, close ${ms}ms`, key, "left:", rest.join(",") || "none");
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
} finally {
  for (const b of busy) b.kill();
}
console.log(`== delay ${delay}, hogs ${hogs}`, JSON.stringify(tally, null, 1));
rmSync(root, { recursive: true, force: true });
process.exit(0);
