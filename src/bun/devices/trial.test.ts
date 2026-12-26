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
  for (let i = 0; i < 4; i++) {
    say("=========== round", i);
    await run(`am start -W -a android.settings.${i % 2 ? "SETTINGS --activity-clear-task" : "SETTINGS"}`);
    await run("am start -W -a android.settings.APP_SEARCH_SETTINGS");
    if (i > 1) await Bun.sleep(8000);
    await field("opened");
    await run("input text wall");
    await field("typed");
    await field("typed, later");
    if (i % 2) await run("input keycombination 113 29"); else await run("input keycombination -t 100 113 29");
    await field("all");
    await run("input keyevent 278");
    await Bun.sleep(500);
    await board();
    await field("copied");
    await run("dumpsys input_method | grep -E 'mServedView|mServedInputConnection|mInputShown|mCurId|mCurFocusedWindow=' | head");
    await run("dumpsys clipboard | head -30");
  }
  await run("logcat -d | grep -iE 'clip|ANR|InputDispatcher|InputManager|LatinIme|keyevent|settings.intel' | tail -80 | cut -c1-260");
}, 900_000);
