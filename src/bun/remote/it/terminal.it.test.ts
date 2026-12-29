// POSIX-only test suite (a shell with POSIX commands).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// A terminal on the phone, through a real core, relay, session and shell: who may open it, what needs the unlock window, whose size counts,
// how it ends, and what the log keeps.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TerminalAct, TerminalMessages, TerminalOwner } from "@agetor/remote-protocol/terminal";
import type { TestPhone } from "@agetor/remote-protocol/test-client";
import { connectDevice, startCore, until, type CoreHandle } from "./harness.ts";

let core: CoreHandle;
let workdir: string;
let task: TerminalOwner;
let project: TerminalOwner;

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  workdir = realpathSync(mkdtempSync(path.join(tmpdir(), "agt-term-")));
  core = await startCore({ devices: [{ name: "Owner", level: "configure" }, { name: "Operator", level: "operate" }, { name: "Tablet", level: "configure" }], env: { SHELL: "/bin/sh", PS1: "$ ", ENV: "" } });
  const made = await core.api("POST", "/tasks", { title: "Shop", prompt: "x", workdir, isolation: "none", agent: "claude-code" });
  task = { kind: "task", id: ((await made.json()) as { id: string }).id };
  await core.api("POST", "/projects", { path: workdir });
  const crew = await core.api("POST", "/crews", { name: "Shop", folders: [{ path: workdir }] });
  const body = (await crew.json()) as { id?: string; crew?: { id: string } };
  project = { kind: "crew", id: (body.id ?? body.crew?.id)! };
}, 60_000);
if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  await core?.stop();
  rmSync(workdir, { recursive: true, force: true });
});

let ids = 0;
async function open(phone: TestPhone, view: string, owner = task): Promise<string> {
  const id = `open-${++ids}`;
  await phone.sendMessage("terminal-open", { id, view, owner });
  return await Promise.race([
    phone.next("ok", (m) => m.id === id).then(() => "ok"),
    phone.next<{ id: string; code: string }>("error", (m) => m.id === id).then((e) => e.code),
  ]);
}
const act = (phone: TestPhone, view: string, act: TerminalAct) => phone.sendMessage("terminal-act", { view, act: act as unknown as Record<string, unknown> });
const show = (phone: TestPhone, view: string, tab: string | null = null, cols = 44, rows = 12) => phone.sendMessage("terminal-show", { view, tab, cols, rows });
const refusedWith = async (phone: TestPhone, view: string) => (await phone.next<{ id: string; code: string }>("error", (m) => m.id === view)).code;
const over = (phone: TestPhone) => phone.next<TerminalMessages["terminal-over"]>("terminal-over");
const log = async () => ((await (await core.api("GET", "/remote-access/log?limit=100")).json()) as { rows: { action: string; target: string | null }[] }).rows.reverse();

/** What the phone has on its screen, once it says this. */
async function sees(phone: TestPhone, view: string, text: string | RegExp, ms = 8000): Promise<TerminalMessages["terminal-screen"]> {
  const end = Date.now() + ms;
  for (;;) {
    const screen = await phone.next<TerminalMessages["terminal-screen"]>("terminal-screen", (s) => s.view === view, Math.max(1, end - Date.now()));
    await phone.sendMessage("terminal-drawn", { view, n: screen.n });
    const all = screen.lines.map((l) => l.runs.map((r) => r.text).join("")).join("\n");
    if (typeof text === "string" ? all.includes(text) : text.test(all)) return screen;
  }
}
const run = async (phone: TestPhone, view: string, tab: string | null, command: string) => {
  await act(phone, view, { kind: "text", tab: tab!, text: command });
  await act(phone, view, { kind: "key", tab: tab!, key: "Enter", ctrl: false, alt: false, shift: false });
};

describe.skipIf(AGETOR_WINDOWS_SKIP)("a terminal on the phone", () => {
  test("needs the highest level and the unlock window, runs commands, and leaves no word of them in the log", async () => {
    await connectDevice(core, 1);
    const operator = core.devices[1]!.phone;
    await operator.unlock();
    expect(await open(operator, "o")).toBe("level");

    await connectDevice(core, 0);
    const { phone } = core.devices[0]!;
    expect(await open(phone, "a")).toBe("unlock");
    await phone.unlock(6000);
    const locked = Date.now() + 6200;
    expect(await open(phone, "a", { kind: "task", id: "no-such-task" })).toBe("gone");
    expect(await open(phone, "a", { kind: "crew", id: "no-such-project" })).toBe("gone");
    expect(await open(phone, "a")).toBe("ok");
    // With none open yet, it makes one.
    await show(phone, "a");
    const { tabs, shown } = await phone.next<TerminalMessages["terminal-state"]>("terminal-state", (s) => s.shown !== null);
    expect(tabs).toEqual([{ id: shown!, title: "Terminal 1", folder: workdir }]);
    await run(phone, "a", shown, "echo $((40 + 2))-secret; stty size; pwd");
    expect(await sees(phone, "a", "42-secret")).toMatchObject({ cols: 44, rows: 12, tab: shown });
    await run(phone, "a", shown, "stty size");
    await sees(phone, "a", /^12 44/m);

    // The window is over: what is printed still shows, and nothing more is done.
    await run(phone, "a", shown, `sleep ${Math.max(0, locked - Date.now()) / 1000 + 0.5}; echo la''ter`);
    await Bun.sleep(Math.max(0, locked - Date.now()));
    await act(phone, "a", { kind: "text", tab: shown!, text: "x" });
    expect(await refusedWith(phone, "a")).toBe("unlock");
    await act(phone, "a", { kind: "new", place: null });
    expect(await refusedWith(phone, "a")).toBe("unlock");
    await act(phone, "a", { kind: "close", tab: shown! });
    expect(await refusedWith(phone, "a")).toBe("unlock");
    await show(phone, "a", "another");
    expect(await refusedWith(phone, "a")).toBe("unlock");
    await sees(phone, "a", "later");
    await show(phone, "a", shown, 30, 8);
    expect((await sees(phone, "a", "later"))).toMatchObject({ cols: 30, rows: 8, fresh: true });

    // A second view ends the first. The shell goes on, with what is on its screen.
    await phone.unlock();
    expect(await open(phone, "b")).toBe("ok");
    expect(await over(phone)).toEqual({ view: "a", reason: "replaced" });
    await show(phone, "b");
    expect(await sees(phone, "b", "later")).toMatchObject({ tab: shown });
    // Another one, and back when it ends.
    await act(phone, "b", { kind: "new", place: null });
    const second = await phone.next<TerminalMessages["terminal-state"]>("terminal-state", (s) => s.tabs.length === 2 && s.shown !== shown);
    // What was typed for the one that was there before is not for this one.
    await run(phone, "b", shown, "exit");
    await run(phone, "b", second.shown, "echo sti''ll");
    await sees(phone, "b", "still");
    await run(phone, "b", second.shown, "exit");
    await phone.next<TerminalMessages["terminal-state"]>("terminal-state", (s) => s.tabs.length === 1 && s.shown === shown);
    expect(second.tabs.map((t) => t.title)).toEqual(["Terminal 1", "Terminal 2"]);
    await phone.sendMessage("terminal-close", { view: "b" });
    await act(phone, "b", { kind: "text", tab: shown!, text: "x" });
    expect(await over(phone)).toEqual({ view: "b", reason: "gone" });

    await until(async () => (await log()).filter((r) => r.action === "terminal-close").length === 2, 5000, "the log");
    const rows = (await log()).filter((r) => r.action.startsWith("terminal-"));
    expect(rows.map((r) => r.action)).toEqual(["terminal-open", "terminal-use", "terminal-close", "terminal-open", "terminal-use", "terminal-close"]);
    expect(JSON.stringify(rows)).toContain(task.id);
    for (const [name, bytes] of core.files()) if (/log|sqlite/.test(name)) expect(bytes.includes("-secret"), name).toBe(false);
  }, 60_000);

  test("a flood of output neither fills the line nor hides what comes after it", async () => {
    await connectDevice(core, 0);
    const { phone } = core.devices[0]!;
    await phone.unlock();
    expect(await open(phone, "f", project)).toBe("ok");
    await show(phone, "f");
    const { places, shown } = await phone.next<TerminalMessages["terminal-state"]>("terminal-state", (s) => s.shown !== null);
    expect(places.map((p) => p.id)).toEqual([workdir]);
    await run(phone, "f", shown, "yes flood");
    await sees(phone, "f", "flood\nflood");
    await Bun.sleep(300);
    await act(phone, "f", { kind: "text", tab: shown!, text: "\x03" });
    await run(phone, "f", shown, "echo d''one");
    await sees(phone, "f", "done");
    // Lines that end in another space than the usual one, and marks without end, are lines like any other.
    await run(phone, "f", shown, "printf '\\302\\240\\n'; printf 'a'; for i in 1 2 3 4 5; do printf '\\314\\201%.0s' $(seq 5000); done; echo; echo go''es on");
    await sees(phone, "f", "goes on");
    await phone.sendMessage("terminal-close", { view: "f" });
  }, 30_000);

  test("another phone takes it over, and a phone that is removed loses it", async () => {
    await connectDevice(core, 0);
    await connectDevice(core, 2);
    const { phone, id } = core.devices[0]!;
    const tablet = core.devices[2]!.phone;
    await phone.unlock();
    await tablet.unlock();
    for (const [it, view] of [[phone, "p"], [tablet, "t"]] as const) {
      expect(await open(it, view, project)).toBe("ok");
      await show(it, view);
      await sees(it, view, "done");
    }
    expect(await over(phone)).toEqual({ view: "p", reason: "replaced" });
    // Asked for twice under one name: the first one is let go, and nothing is left behind.
    expect(await Promise.all([open(phone, "q"), open(phone, "q")])).toEqual(["gone", "ok"]);
    await show(phone, "q");
    await phone.next<TerminalMessages["terminal-state"]>("terminal-state", (s) => s.view === "q" && s.shown !== null);
    const before = (await log()).filter((r) => r.action === "terminal-close").length;
    expect((await core.api("DELETE", `/remote-access/devices/${id}`)).ok).toBe(true);
    await until(async () => (await log()).filter((r) => r.action === "terminal-close").length === before + 1, 5000, "it to end");
  }, 30_000);
});
