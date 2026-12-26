import { afterAll, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-trial-"));
const name = process.env.AGETOR_REAL_ANDROID!;
const settle = process.env.WHO !== "2";
afterAll(async () => { await (await import("./devices.ts")).stopDevices(); });
test("trial", async () => {
  const { openScreen } = await import("./devices.ts");
  const { emulatorOf } = await import("./emulator.ts");
  const { listAvds } = await import("./android-sdk.ts");
  const t0 = Date.now();
  const say = (...w: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}]`, ...w);
  const screen = await openScreen({ device: { id: `android:${name}` }, user: "t" }, { onFrame() {}, onState() {}, onGone() {} });
  screen.show({ width: 600, height: 900, scale: 1 });
  while (!screen.ready) await Bun.sleep(500);
  const { shell, grpc } = await emulatorOf(listAvds().find((a) => a.name === name)!);
  const run = async (c: string) => { const s = Date.now(); const out = (await shell.run(`${c} 2>&1`).catch(String)).trim(); say(`$ ${c} (${Date.now() - s} ms)`, out.slice(0, 1500)); return out; };
  const field = async (when: string) => {
    const xml = await shell.run("rm -f /sdcard/ui.xml; uiautomator dump /sdcard/ui.xml 2>&1; cat /sdcard/ui.xml").catch(String);
    const nodes = xml.match(/<node [^>]*>/g) ?? [];
    say(when, nodes.length, nodes.filter((n) => /edit_text|EditText|focused="true"|aerr/.test(n)).map((n) => n.replace(/ (index|package|checkable|checked|clickable|enabled|focusable|scrollable|long-clickable|password)="[^"]*"/g, "")).join("\n   ") || xml.slice(0, 200));
  };
  const board = async () => say("clipboard", JSON.stringify((await grpc.call("getClipboard")).text(1)));
  if (settle) for (const end = Date.now() + 240_000; Date.now() < end && !(Number.parseFloat(await shell.run("cat /proc/loadavg")) < 3); await Bun.sleep(5000));
  await run("cat /proc/loadavg; getprop ro.build.fingerprint; settings get secure default_input_method; settings get secure show_ime_with_hard_keyboard");
  await run("logcat -c");
  const real = shell.run.bind(shell);
  shell.run = async (c: string) => { const s = Date.now(); const out = await real(c).catch((e) => { say("   >", c, "FAILED", String(e)); throw e; }); if (!c.includes("uiautomator")) say(`   > ${c} (from ${((s - t0) / 1000).toFixed(2)}, ${Date.now() - s} ms)`, out.trim().slice(0, 300)); return out; };
  const all = () => screen.input({ t: "key", down: true, key: "a", code: "KeyA", keyCode: 65, text: "", modifiers: 2, location: 0, repeat: false });
  const rounds: Record<string, () => Promise<unknown>> = {
    "the test's": async () => { screen.input({ t: "text", text: "wall" }); all(); say("copied", JSON.stringify(await screen.copy(false))); },
    "text alone": async () => { screen.input({ t: "text", text: "wall" }); await Bun.sleep(3000); },
    "text, all": async () => { screen.input({ t: "text", text: "wall" }); all(); await Bun.sleep(3000); },
    "text, copy": async () => { screen.input({ t: "text", text: "wall" }); say("copied", JSON.stringify(await screen.copy(false))); },
    "by the shell": async () => { await shell.run("input text wall"); await shell.run("input keycombination 113 29"); await shell.run("input keyevent 278"); await Bun.sleep(300); await board(); },
    "by the shell, slower": async () => { await shell.run("input text wall"); await Bun.sleep(1000); await shell.run("input keycombination 113 29"); await Bun.sleep(1000); await shell.run("input keyevent 278"); await Bun.sleep(300); await board(); },
  };
  for (const scroll of [false, true]) for (const [what, go] of Object.entries(rounds)) {
    say("===========", what, scroll ? "after a scroll" : "");
    await shell.run("am force-stop com.google.android.settings.intelligence");
    await shell.run("am start -W -a android.settings.SETTINGS --activity-clear-task");
    if (scroll) for (let i = 0; i < 60; i++) { screen.input({ t: "wheel", x: 150, y: 400, dx: 0, dy: i % 30 < 15 ? -20 : 20, modifiers: 0 }); await Bun.sleep(16); }
    await shell.run("am start -W -a android.settings.APP_SEARCH_SETTINGS");
    await field("opened");
    await go();
    await field("then");
    all();
    say("copied again", JSON.stringify(await screen.copy(false)));
    await field("later");
  }
  await run("logcat -d | grep -iE 'clip|ANR|InputDispatcher|InputManager|LatinIme|keyevent|settings.intel' | tail -80 | cut -c1-260");
}, 900_000);
