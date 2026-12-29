// POSIX-only test suite (shell/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// The live view through a real core, relay and session: who may open it, what needs the unlock window, how it ends, and what the log keeps.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LiveAct, LiveMessages } from "@agetor/remote-protocol/live";
import type { TestPhone } from "@agetor/remote-protocol/test-client";
import { findBrowser } from "../../browser/find.ts";
import { connectDevice, startCore, until, type CoreHandle } from "./harness.ts";

const SECRET = "hunter2-typed-on-the-phone";
let core: CoreHandle;
let site: ReturnType<typeof Bun.serve>;
let workdir: string;
let taskId = "";
const typed: string[] = [];
const withChrome = test.skipIf(AGETOR_WINDOWS_SKIP || (findBrowser() === null && !process.env.CI));

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  site = Bun.serve({
    port: 0,
    fetch: async (req) => {
      if (req.method === "POST") return typed.push(await req.text()), new Response("");
      return new Response(`<title>Secret page</title><body style="margin:0"><input id="i" style="position:absolute;left:20px;top:20px;width:200px;height:30px">
        <script>i.oninput = () => fetch("/", { method: "POST", body: i.value })</script>`, { headers: { "content-type": "text/html" } });
    },
  });
  workdir = mkdtempSync(path.join(tmpdir(), "agt-live-"));
  core = await startCore({ devices: [{ name: "Operator", level: "operate" }, { name: "Responder", level: "respond" }] });
  const made = await core.api("POST", "/tasks", { title: "Shop", prompt: "x", workdir, isolation: "none", agent: "claude-code" });
  taskId = ((await made.json()) as { id: string }).id;
}, 60_000);
if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  await core?.stop();
  void site?.stop(true);
  rmSync(workdir, { recursive: true, force: true });
});

let ids = 0;
async function open(phone: TestPhone, live: string, task = taskId): Promise<string> {
  const id = `open-${++ids}`;
  await phone.sendMessage("live-open", { id, live, taskId: task });
  return await Promise.race([
    phone.next("ok", (m) => m.id === id).then(() => "ok"),
    phone.next<{ id: string; code: string }>("error", (m) => m.id === id).then((e) => e.code),
  ]);
}
const act = (phone: TestPhone, live: string, act: LiveAct) => phone.sendMessage("live-act", { live, act: act as unknown as Record<string, unknown> });
const refusedWith = async (phone: TestPhone, live: string) => (await phone.next<{ id: string; code: string }>("error", (m) => m.id === live)).code;
const log = async () => ((await (await core.api("GET", "/remote-access/log?limit=100")).json()) as { rows: { action: string; target: string | null }[] }).rows.reverse();

describe.skipIf(AGETOR_WINDOWS_SKIP)("the live view", () => {
  withChrome("needs the level and the unlock window, types into a page, and leaves no word of it in the log", async () => {
    await connectDevice(core, 1);
    const responder = core.devices[1]!.phone;
    await responder.unlock();
    expect(await open(responder, "r1")).toBe("level");

    await connectDevice(core, 0);
    const { phone } = core.devices[0]!;
    expect(await open(phone, "a")).toBe("unlock");
    await phone.unlock(8000);
    const locked = Date.now() + 8200;
    expect(await open(phone, "a", "no-such-task")).toBe("gone");
    expect(await open(phone, "a")).toBe("ok");
    await act(phone, "a", { kind: "open", address: site.url.href });
    const size = { width: 390, height: 700, scale: 3, wide: false };
    let state = await phone.next<LiveMessages["live-state"]>("live-state", (s) => s.shown !== null);
    const tab = state.shown!;
    await phone.sendMessage("live-show", { live: "a", n: 1, tab, ...size });
    const picture = await phone.next<LiveMessages["live-picture"]>("live-picture", (p) => p.tab === tab, 30_000);
    expect(picture).toMatchObject({ live: "a", width: 390, height: 700, x: 0, y: 0, partWidth: picture.across });
    expect(new TextDecoder().decode(picture.bytes.subarray(0, 4))).toBe("RIFF");
    await phone.sendMessage("live-drawn", { live: "a", n: picture.n });
    await until(async () => (state = await phone.next<LiveMessages["live-state"]>("live-state")).tabs[0]?.title === "Secret page", 10_000, "the title").catch(() => undefined);
    // A finger down and up, in the order they were sent.
    await act(phone, "a", { kind: "touch", tab, phase: "down", x: 60, y: 35 });
    await act(phone, "a", { kind: "touch", tab, phase: "up", x: 60, y: 35 });
    await phone.next<LiveMessages["live-state"]>("live-state", (s) => s.typing);
    await act(phone, "a", { kind: "text", tab, text: SECRET });
    await until(() => typed.includes(SECRET), 5000, "the text on the page");

    // The window is over: nothing more is done, and what needs no window still works.
    await Bun.sleep(Math.max(0, locked - Date.now()));
    await act(phone, "a", { kind: "text", tab, text: "x" });
    expect(await refusedWith(phone, "a")).toBe("unlock");
    await phone.sendMessage("live-show", { live: "a", n: 2, tab: "another", ...size });
    expect(await refusedWith(phone, "a")).toBe("unlock");
    await phone.sendMessage("live-show", { live: "a", n: 3, tab, ...size, wide: true });
    await until(async () => {
      const p = await phone.next<LiveMessages["live-picture"]>("live-picture");
      await phone.sendMessage("live-drawn", { live: "a", n: p.n });
      return p.width === 1280;
    }, 10_000, "a picture as large as a computer");
    expect(typed.at(-1)).toBe(SECRET);

    // A second one ends the first, and a closed one is gone.
    await phone.unlock();
    expect(await open(phone, "b")).toBe("ok");
    expect(await phone.next<LiveMessages["live-over"]>("live-over")).toEqual({ live: "a", reason: "replaced" });
    await phone.sendMessage("live-close", { live: "b" });
    await act(phone, "b", { kind: "text", tab, text: "x" });
    expect(await phone.next<LiveMessages["live-over"]>("live-over")).toEqual({ live: "b", reason: "gone" });

    await until(async () => (await log()).filter((r) => r.action === "live-close").length === 2, 5000, "the log");
    const rows = (await log()).filter((r) => r.action.startsWith("live-"));
    expect(rows.map((r) => r.action)).toEqual(["live-open", "live-use", "live-close", "live-open", "live-close"]);
    expect(JSON.stringify(rows)).toContain(taskId);
    expect(JSON.stringify(rows)).toContain(tab);
    for (const [name, bytes] of core.files()) if (/log|sqlite/.test(name) && !name.startsWith("browser")) expect(bytes.includes(SECRET), name).toBe(false);
    expect(JSON.stringify(rows)).not.toContain(String(site.port));
  }, 90_000);

  withChrome("ends when the phone is removed", async () => {
    await connectDevice(core, 0);
    const { phone, id } = core.devices[0]!;
    await phone.unlock();
    // Two with one name, before the first is there: one of them stays.
    expect((await Promise.all([open(phone, "c"), open(phone, "c")])).sort()).toEqual(["gone", "ok"]);
    expect((await core.api("DELETE", `/remote-access/devices/${id}`)).ok).toBe(true);
    await until(async () => (await log()).filter((r) => r.action === "live-close").length === 4, 5000, "it to end");
  }, 30_000);
});
