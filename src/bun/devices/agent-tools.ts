/**
 * Phones and tablets as tools for an agent (docs/architecture/devices.md#agents).
 * A device is a tab of its task, so the user sees it in the panel. The work on
 * it is done by agent-device.
 */
import { rm } from "node:fs/promises";
import path from "node:path";
import { type BrowserShot, posterOf } from "../../shared/browser-tools.ts";
import { type DevicePlatform, type DeviceSettings, type DeviceTool, parseDeviceSettings, platformOf, TEXT_SIZES, type TextSize, titleOfDevice } from "../../shared/device.ts";
import { DEVICE_TOOLS } from "../../shared/device-tools.ts";
import { MAX_PINNED, PINNED_LENGTH } from "../../shared/page-comment.ts";
import { inlineText, randomHandoffNonce } from "../../shared/pipeline.ts";
import { type McpTool, toolText, type ToolAnswer } from "../agent-mcp.ts";
import { unlessGone } from "../browser/agent-access.ts";
import { ANSWER_MS, askUser, beforeOf, type BrowserAgent, fenced, inTurn, isRecord, listOf, nameFor, newFile, pngSize, refuse, safely, tell, text, whenTurnEnds } from "../browser/agent-common.ts";
import { mp4Facts } from "../browser/mp4.ts";
import { clipLines } from "../browser/outline.ts";
import { type AgentDevice, agentDevices, commentsChanged } from "../browser/tabs.ts";
import { op } from "../db-async.ts";
import { isTaskRunLive } from "../orchestrator.ts";
import { DeviceError, type Hand, handOf, type Json, readyFor } from "./agent-device.ts";
import { appLines, endOfLog } from "./app-log.ts";
import { linesOf, middleOf, readScreen, type ScreenRead, shownAs, spotOf, targetOf } from "./agent-screen.ts";
import { DeviceLimitError } from "./devices.ts";
import { LockedEmulator } from "./emulator.ts";
import { deviceToOpen, isIn, isNamed, whenOn } from "./pick.ts";
import type { RunningDevice } from "./running.ts";
import type { DeviceScreen } from "./screen.ts";
import { downloadTool, toolDownload, toolScript } from "./tools.ts";

const MAX_STEPS = 25;
const MAX_SHOTS = 6;
/** No step is begun after this: some harnesses give up on a tool after a minute. */
const STEPS_MS = 25_000;
/** What a step waits for something to appear, unless it says how long. */
const WAIT_MS = 10_000;
const MAX_WAIT_MS = 30_000;
/** So long what is on a device may take to turn with it. */
const TURN_MS = 3000;
/** So long a part that something lies over may take to come free. Nothing was tapped until then. */
const FREE_MS = 3000;
const NOT_FREE = /^target_(receiver_unconfirmed|covered|not_hittable)$/;
/** Longer sides cost an agent more and show it nothing more. */
const PICTURE_EDGE = 1600;
/** Android's own recorder ends after three minutes. */
const LONGEST_VIDEO_MS = 170_000;

// ── slow things ─────────────────────────────────────────────────────────────

interface Work {
  over: Promise<ToolAnswer>;
  says: string;
}

const under = new Map<string, Work>();

/** Answers in time whatever `work` takes: then with what it does now, and the same call again waits on. */
async function patiently(name: string, args: Record<string, unknown>, { speaker }: BrowserAgent, work: (says: (now: string) => void) => Promise<ToolAnswer>): Promise<ToolAnswer> {
  const key = JSON.stringify([speaker.id, name, args]);
  let mine = under.get(key);
  if (!mine) {
    const made: Work = { says: "", over: Promise.resolve(toolText("")) };
    made.over = work((now) => (made.says = now));
    made.over.catch(() => {});
    under.set(key, (mine = made));
  }
  const { over } = mine;
  const forget = () => under.get(key)?.over === over && under.delete(key);
  const got = await Promise.race([over, Bun.sleep(ANSWER_MS).then(() => null)]).catch((e: unknown) => {
    forget();
    throw e;
  });
  if (got) {
    forget();
    return got;
  }
  // An agent that never asks again gets nothing old later.
  void over.catch(() => {}).then(() => Bun.sleep(2 * 60_000)).then(forget);
  return toolText(`Not done yet: ${mine.says || "the device is slow"}. Call ${name} again with the same arguments to wait on.`);
}

// ── which device ────────────────────────────────────────────────────────────

/** The one an agent used last, for a call that names none. */
const lastDevice = new Map<string, string>();
const reads = new Map<string, ScreenRead>();

/** One that is open. */
async function deviceFor(agent: BrowserAgent, name: string | undefined): Promise<AgentDevice> {
  const all = await agentDevices(agent.owner);
  const last = all.find((d) => d.id === lastDevice.get(agent.speaker.id));
  const device = name === undefined ? last ?? all.at(-1) : last && isNamed(last.device, name) ? last : all.findLast((d) => isNamed(d.device, name));
  if (!device) return refuse(all.length === 0 ? `no device is open: use ${DEVICE_TOOLS.open.name} first` : `${name} is not open. Open ${all.length === 1 ? "is" : "are"} ${all.map((d) => isIn(d.device)).join("; ")}`);
  lastDevice.set(agent.speaker.id, device.id);
  return device;
}

const missingFor = (platform: DevicePlatform): DeviceTool[] => (["agent-device", ...(platform === "ios" ? ["serve-sim" as const] : [])] satisfies DeviceTool[]).filter((t) => !toolScript(t));

/** The user is asked once for what isn't on this computer. */
async function getTools(agent: BrowserAgent, platform: DevicePlatform): Promise<void> {
  const missing = missingFor(platform);
  if (missing.length === 0) return;
  const what = missing.join(" and ");
  const got = await askUser(agent, {
    key: "device-tools",
    title: `Download ${what}`,
    more: `Agents use a phone through ${missing.length === 1 ? "this open source program" : "these open source programs"}. ${missing.length === 1 ? "It comes" : "They come"} from npm, about ${missing.length * 2} MB, and ${missing.length === 1 ? "stays" : "stay"} in Agetor's own folder.`,
    yes: "Download",
    no: "Not now",
  }, async () => {
    for (const tool of missing) if (!(await downloadTool(tool, () => {})) && !toolScript(tool)) throw new Error(toolDownload().failed ?? `${tool} is being downloaded already: try again in a moment`);
  }).catch((e: Error) => refuse(e.message));
  if (got === null) refuse(`the user has not answered yet whether ${what} may be downloaded, which this needs. The question stays open: do something else and call this again later`);
  if (!got) refuse(`the user does not want ${what} on this computer, which this needs. Go on without a device`);
}

/** A device that is on, and the hand on it. */
interface Used {
  device: AgentDevice;
  running: RunningDevice;
  screen: DeviceScreen;
  hand: Hand;
}

type Says = (now: string) => void;

/** For its shell. */
const inShell = ({ device, running }: Pick<Used, "device" | "running">): string =>
  platformOf(device.device.id) === "ios" ? `For commands in your shell its id is ${running.name}.` : `For commands in your shell its serial is ${running.name}, as in \`ANDROID_SERIAL=${running.name}\`.`;

/** Only started: that takes nothing but the system's own tools, and is all an agent needs that works on it in its shell. */
async function start(agent: BrowserAgent, device: AgentDevice): Promise<Used> {
  const { running, screen } = await whenOn(device).catch((e: unknown) => {
    const { name } = DEVICE_TOOLS.open;
    if (e instanceof LockedEmulator) {
      return refuse(`${titleOfDevice(device.device)} runs already, started from a shell or by Android Studio, and can't be shown here. If you started it yourself, end it with \`adb -s ${e.serial} emu kill\`, wait until \`adb devices\` doesn't list it any more, and call ${name} again. If not, leave it alone and call ${name} with its name and fresh: true, for one like it with nothing on it`);
    }
    if (e instanceof DeviceLimitError) return refuse(`the user allows ${e.limit === 1 ? "one device" : `${e.limit} devices`} at once, and no more can start now. Don't start one in your shell instead: go on without it, or ask the user to close one or to raise the limit`);
    throw e;
  });
  await screen.refresh();
  stayOn(agent, device);
  return { device, running, screen, hand: handOf(running, platformOf(device.device.id)) };
}

/** With all it takes to read its screen and tap on it. */
async function use(agent: BrowserAgent, device: AgentDevice, says: Says = () => {}): Promise<Used> {
  const platform = platformOf(device.device.id);
  if (missingFor(platform).length) says("the user is asked whether a program this needs may be downloaded");
  await getTools(agent, platform);
  says(`${titleOfDevice(device.device)} starts`);
  const used = await start(agent, device);
  if (platform === "ios") says(`Xcode builds the small app that taps for you, which it does once and which can take some minutes. ${inShell(used)}`);
  await readyFor(platform);
  return used;
}

const STAY_MS = 10 * 60_000;
const staying = new Set<string>();

/** What an agent does in its shell isn't seen here, and a tab nobody uses falls asleep, with its device. So it stays on while the agent's turn goes on. */
function stayOn({ speaker }: BrowserAgent, device: AgentDevice): void {
  const key = `${speaker.id} ${device.id}`;
  if (staying.has(key)) return;
  staying.add(key);
  const again = setInterval(() => void isTaskRunLive(speaker.id).catch(() => true).then((live) => {
    if (live && device.used()) return;
    clearInterval(again);
    staying.delete(key);
  }), STAY_MS);
  again.unref();
}

// ── what is answered ────────────────────────────────────────────────────────

const headOf = ({ device, screen }: Used, app = ""): string => `Device: ${isIn(device.device)}${screen.landscape ? ", on its side" : ""}${app ? `\nApp in front: ${inlineText(app, randomHandoffNonce())}` : ""}`;

async function readNow({ device, hand }: Used): Promise<ScreenRead> {
  const read = readScreen(await hand.do(["snapshot"]));
  reads.set(device.id, read);
  return read;
}

async function describe(used: Used): Promise<string> {
  try {
    await used.screen.refresh();
    const read = await readNow(used);
    const lines = linesOf(read);
    return [headOf(used, read.app), lines.length ? fenced(clipLines(lines), "screen") : "The app says nothing about what is on the screen. Take a picture, and tap by place."].join("\n");
  } catch (e) {
    return `${headOf(used)}\nThe screen could not be read: ${(e as Error).message}`;
  }
}

// ── the tools ───────────────────────────────────────────────────────────────

const DEVICE_ARG = { type: "string", description: "Which device: ios, android, or its name, such as iPhone 17. Omit for the one you used last." };

const OPEN_ARGS = {
  type: "object",
  properties: {
    device: { type: "string", description: "ios, android, or the name of a device, such as iPhone 17, or what avdmanager or simctl call it. Omit for the one this project uses." },
    app: { type: "string", description: "The app to open: the .app, .apk or .ipa you built, by its path, which installs it first, or the id or name of one that is installed, such as com.acme.shop. Omit to only start the device." },
    link: { type: "string", description: "Open this address: a link into the app, or a web page in the device's browser." },
    fresh: { type: "boolean", description: "Use a new device of this kind with nothing on it, which is deleted when its tab is closed. For a first start, or to begin without accounts." },
  },
};

const LOOK_ARGS = {
  type: "object",
  properties: {
    device: DEVICE_ARG,
    what: { type: "array", items: { type: "string", enum: ["screen", "picture", "log"] }, description: "screen: what is there, each part with a name such as e12. picture: what it looks like. log: what the app wrote since you opened it. Omit for screen." },
    devices: { type: "array", items: { type: "string" }, description: "One picture of each of these open devices, for the user side by side, such as [\"ios\", \"android\"]." },
    themes: { type: "array", items: { type: "string", enum: ["light", "dark"] }, description: "One picture for each of these." },
    texts: { type: "array", items: { type: "string", enum: [...TEXT_SIZES] }, description: "One picture for each of these text sizes." },
    label: { type: "string", maxLength: 120, description: "What the picture shows, for the user, in a few words." },
    before: { type: "array", items: { type: "string" }, description: "Earlier pictures to compare with, by their files, one for each this takes, in the same order. The user sees them side by side as before and after." },
  },
};

const PLACE = { type: "array", items: { type: "number", minimum: 0, maximum: 100 }, minItems: 2, maxItems: 2 };
const ACT_ARGS = {
  type: "object",
  properties: {
    device: DEVICE_ARG,
    steps: {
      type: "array",
      minItems: 1,
      maxItems: MAX_STEPS,
      items: {
        type: "object",
        properties: {
          do: { type: "string", enum: ["tap", "hold", "type", "key", "scroll", "swipe", "back", "home", "turn", "answer", "set", "wait", "link", "restart", "close"], description: "restart: end the app and open it again. close: you are done with the device." },
          on: { type: "string", description: "tap, hold, type: the part, by its name from the last answer, such as e12, by the words on it, or by its name in the code, such as id=pay-button. scroll: go on until this shows." },
          at: { ...PLACE, description: "tap, hold, swipe: a place instead, for what has no name: how far from the left and from the top, in percent of the screen." },
          to: { description: "scroll: down, up, left, right, top or bottom. swipe: the place where it ends, as at.", anyOf: [{ type: "string", enum: ["down", "up", "left", "right", "top", "bottom"] }, PLACE] },
          text: { type: "string", description: "type: what to write; it replaces what is in the field. wait: a text to wait for. answer: the button to press, when it is not a plain yes or no." },
          add: { type: "boolean", description: "type: write behind what is there instead." },
          key: { type: "string", enum: ["enter", "hide"], description: "key: enter on the keyboard, or hide the keyboard. An iPhone's can't be hidden: use enter there, or tap beside the field." },
          times: { type: "integer", minimum: 1, maximum: 2, description: "tap: 2 for a double tap." },
          accept: { type: "boolean", description: "answer: true to allow what the system or the app asks, false to refuse." },
          dark: { type: "boolean", description: "set: dark mode." },
          size: { type: "string", enum: [...TEXT_SIZES], description: "set: the text size." },
          place: { type: ["object", "null"], properties: { latitude: { type: "number" }, longitude: { type: "number" } }, description: "set: where the device believes it is. null for nowhere special." },
          gone: { type: "string", description: "wait: a text that is to go away." },
          ms: { type: "integer", minimum: 0, maximum: MAX_WAIT_MS, description: "wait: at most this long, or exactly this long without a text." },
          url: { type: "string", description: "link: the address to open." },
        },
        required: ["do"],
      },
    },
  },
  required: ["steps"],
};

const RECORD_ARGS = {
  type: "object",
  properties: {
    do: { type: "string", enum: ["start", "stop"] },
    device: DEVICE_ARG,
    label: { type: "string", maxLength: 120, description: "start: what the video shows, for the user, in a few words." },
    before: { type: "string", description: "start: the file of an earlier video. The user sees the two side by side as before and after." },
  },
  required: ["do"],
};

const COMMENT_ARGS = {
  type: "object",
  properties: {
    device: DEVICE_ARG,
    on: { type: "string", description: "The part it is about, by its name from the last answer, such as e12. Omit for the whole screen." },
    text: { type: "string", maxLength: PINNED_LENGTH, description: "What is wrong there and what it should be." },
  },
  required: ["text"],
};

/** What was opened on a device last, to start it again. */
const apps = new Map<string, string>();
const isLink = (v: unknown): boolean => typeof v === "string" && /^(?!file:)[a-z][\w+.-]*:\S+$/i.test(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

async function open(args: Record<string, unknown>, agent: BrowserAgent): Promise<ToolAnswer> {
  const [name, app, link] = [text(args.device, "device"), text(args.app, "app"), text(args.link, "link")];
  if (link !== undefined && !isLink(link)) refuse("link must be an address, such as acme://cart or https://example.com, and no file of this computer");
  if (app?.startsWith("-")) refuse("app must be a path, an id or a name");
  return patiently(DEVICE_TOOLS.open.name, args, agent, async (says) => {
    says("the device is looked for");
    const { device, note } = await deviceToOpen(agent.owner, name, args.fresh === true);
    lastDevice.set(agent.speaker.id, device.id);
    const platform = platformOf(device.device.id);
    return inTurn(device.id, async () => {
      if (!app && !link) return toolText([note, await openBare(agent, device, says)].filter(Boolean).join("\n"));
      const used = await use(agent, device, says);
      const { hand } = used;
      let id = app;
      if (app && /[\\/]|\.(app|apk|ipa|aab)$/i.test(app)) {
        says("the app is installed");
        const file = path.resolve(agent.speaker.worktreePath ?? agent.speaker.workdir, app);
        const got = await hand.do(["install", file]);
        id = str(got.appId) || str(got.bundleId) || str(got.package) || refuse(`${file} was installed, and which app it is was not said. Open it by its id`);
      }
      says(id ? `${id} opens` : "the link opens");
      // The first command makes the session the others are in.
      if (id) await hand.do(["open", id, ...(link ? [link] : []), "--relaunch", "--no-snapshot"]);
      else await hand.do(["open", link!, "--no-snapshot"]);
      if (id) apps.set(device.id, id);
      if (id) await hand.do(["logs", "clear", "--restart"]).catch(() => hand.do(["logs", "start"])).catch(() => {});
      device.touched();
      return toolText([note, id && app !== id ? `Installed and opened ${id}.` : "", inShell(used), await describe(used)].filter(Boolean).join("\n"));
    });
  });
}

/** Without an app or a link. Whatever else fails, an agent that wants it for its shell gets it. */
async function openBare(agent: BrowserAgent, device: AgentDevice, says: Says): Promise<string> {
  says(`${titleOfDevice(device.device)} starts`);
  const used = await start(agent, device);
  const said = [headOf(used), inShell(used)];
  const missing = missingFor(platformOf(device.device.id));
  if (missing.length) return [...said, `It is on. To see or tap what is on it, your other device tools need ${missing.join(" and ")} on this computer: the user is asked about that when you use one.`].join("\n");
  try {
    await use(agent, device, says);
    says(`it is read what is on the device. ${inShell(used)}`);
    await used.hand.do(["open"]);
    device.touched();
    return [...said, await appsOn(used.hand)].join("\n");
  } catch (e) {
    return [...said, `It is on, but your other device tools can't use it now: ${(e as Error).message}`].join("\n");
  }
}

/** Those somebody put there. */
async function appsOn(hand: Hand): Promise<string> {
  const { apps: got } = await hand.do(["apps"]).catch((): Json => ({}));
  const names = (Array.isArray(got) ? got : []).map((a) => (typeof a === "string" ? a : isRecord(a) ? str(a.bundleId) || str(a.package) || str(a.id) || str(a.name) : "")).filter(Boolean);
  return names.length ? `It is on. Installed are ${inlineText(names.slice(0, 40).join(", "), randomHandoffNonce(), 2000)}.` : "It is on, and has no app of yours yet.";
}

async function look(args: Record<string, unknown>, agent: BrowserAgent): Promise<ToolAnswer> {
  const what = listOf(args.what, "what", ["screen", "picture", "log"]);
  const themes = listOf(args.themes, "themes", ["light", "dark"]);
  const texts = listOf(args.texts, "texts", TEXT_SIZES) as TextSize[];
  const several = args.devices === undefined || args.devices === null ? [] : [args.devices].flat().map((d) => text(d, "devices") ?? refuse("devices must name devices"));
  if (what.length === 0) what.push(themes.length || texts.length || several.length ? "picture" : "screen");
  const devices = several.length ? await Promise.all(several.map((d) => deviceFor(agent, d))) : [await deviceFor(agent, text(args.device, "device"))];
  const looks = (themes.length ? themes : [null]).flatMap((theme) => (texts.length ? texts : [null]).map((size) => ({ theme, size })));
  const count = devices.length * looks.length;
  if (what.includes("picture") && count > MAX_SHOTS) refuse(`at most ${MAX_SHOTS} pictures at once`);
  const before = await beforeOf(agent, args.before, what.includes("picture") ? count : 0, "png");
  return patiently(DEVICE_TOOLS.look.name, args, agent, async (says) => {
    const content: ToolAnswer["content"] = [];
    const say = (t: string) => content.push({ type: "text", text: t });
    const shots: BrowserShot[] = [];
    let app = "";
    for (const device of devices) {
      says(`${titleOfDevice(device.device)} is looked at`);
      await inTurn(device.id, async () => {
        const used = await use(agent, device);
        say(what.includes("screen") ? await describe(used) : headOf(used));
        app ||= reads.get(device.id)?.app ?? "";
        if (what.includes("log")) say(await logOf(used));
        if (!what.includes("picture")) return;
        for (const { theme, size } of looks) {
          const got = await pictureOf(agent, used, { ...(theme && { dark: theme === "dark" }), ...(size && { text: size }) });
          const as = [devices.length > 1 ? titleOfDevice(device.device) : "", theme, size && `${size} text`].filter(Boolean).join(", ");
          const other = before[shots.length];
          shots.push({ ...got.shot, as: as && as[0]!.toUpperCase() + as.slice(1), ...(other && { before: other }) });
          say(`${as || "Picture"}, ${got.shot.width} × ${got.shot.height}, in ${got.shot.path}`);
          content.push({ type: "image", data: got.png.toString("base64"), mimeType: "image/png" });
        }
      });
    }
    if (shots.length) await tell(agent, { label: inlineText(text(args.label, "label") ?? "", randomHandoffNonce(), 120) || app || "The screen", url: devices.map((d) => isIn(d.device)).join(" and "), shots });
    return { content, isError: false };
  });
}

/** `as`: it is set like this meanwhile, and back afterwards. */
async function pictureOf(agent: BrowserAgent, { device, running, screen, hand }: Used, as: Partial<DeviceSettings> = {}): Promise<{ shot: BrowserShot; png: Buffer }> {
  const file = await newFile(agent, "png");
  const was = Object.keys(as).length ? await running.settings() : null;
  try {
    if (was) {
      await running.change(as);
      device.touched();
      // The app draws itself again.
      await Bun.sleep(1500);
    }
    const { width, height } = screen.size;
    const long = Math.max(width, height);
    const points = running.perPoint;
    await hand.do(["screenshot", file, ...(platformOf(device.device.id) === "ios" ? (long * 2 <= PICTURE_EDGE * 1.2 ? ["--pixel-density", "2"] : []) : ["--scale", String(Math.min(1, Math.round((PICTURE_EDGE / (long * points)) * 100) / 100))])]);
  } finally {
    if (was) await running.change({ ...(as.dark !== undefined && was.dark !== null && { dark: was.dark }), ...(as.text && was.text && { text: was.text }) }).catch(() => {});
  }
  const png = Buffer.from(await Bun.file(file).arrayBuffer());
  return { shot: { path: file, as: "", ...pngSize(png) }, png };
}

async function logOf({ device, hand }: Used): Promise<string> {
  const not = (e: Error) => refuse(`the log could not be read: ${e.message}`);
  const file = str((await hand.do(["logs", "path"]).catch(not)).path);
  let log = "";
  try {
    log = file && endOfLog(file);
  } catch (e) {
    // There is no file before the first line.
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") not(e as Error);
  }
  const lines = appLines(log, platformOf(device.device.id));
  return lines.length ? fenced(clipLines(lines), "screen") : "The app wrote nothing to its log since you opened it.";
}

// ── steps ───────────────────────────────────────────────────────────────────

type Step = Record<string, unknown> & { do: string };

/** Only that each step has what it needs: whether it can be done, the device tells. */
function parseStep(raw: unknown, i: number): Step {
  const at = `step ${i + 1}`;
  if (!isRecord(raw)) return refuse(`${at} must be an object`);
  const step = Object.fromEntries(Object.entries(raw).filter(([k, v]) => v !== null || k === "place")) as Step;
  const isPlace = (v: unknown) => Array.isArray(v) && v.length === 2 && v.every((n) => Number.isFinite(n) && n >= 0 && n <= 100);
  const needs = (is: boolean, what: string) => void (is || refuse(`${at} (${String(raw.do)}) needs ${what}`));
  const has = (v: unknown) => typeof v === "string" && v !== "";
  for (const n of ["on", "text", "gone", "url"]) if (step[n] !== undefined && typeof step[n] !== "string") refuse(`${n} in ${at} must be text`);
  switch (raw.do) {
    case "tap": case "hold": needs(has(step.on) || isPlace(step.at), "on, or at with two numbers from 0 to 100"); return step;
    case "type": needs(typeof step.text === "string", "text"); return step;
    case "key": needs(step.key === "enter" || step.key === "hide", "key: enter or hide"); return step;
    case "scroll": needs(["down", "up", "left", "right", "top", "bottom"].includes(String(step.to ?? "down")), "to: down, up, left, right, top or bottom"); return step;
    case "swipe": needs(isPlace(step.at) && isPlace(step.to), "at and to, each with two numbers from 0 to 100"); return step;
    case "answer": needs(typeof step.accept === "boolean", "accept"); return step;
    case "set": needs(Object.keys(settingsIn(step)).length > 0, "dark, size or place"); return step;
    case "link": needs(isLink(step.url), "url, an address such as acme://cart"); return step;
    case "back": case "home": case "turn": case "wait": case "restart": case "close": return step;
    default: return refuse(`${at} has no known do`);
  }
}

const settingsIn = ({ dark, size, place }: Step): Partial<DeviceSettings> => parseDeviceSettings({ dark, text: size, place });

async function doStep({ device, running, screen, hand }: Used, step: Step, isFirst: boolean): Promise<void> {
  const read = reads.get(device.id);
  const on = step.on === undefined ? null : targetOf(step.on as string, read, isFirst) ?? refuse(`there is no ${String(step.on)} in what you saw last`);
  const { width, height } = screen.size;
  const placeOf = (v: unknown) => [width, height].map((side, i) => String(Math.round(((v as number[])[i]! / 100) * side * running.perPoint)));
  let at: string[] | null = null;
  const target = () => at ?? (on === null ? placeOf(step.at) : [on]);
  /** What the step before moves may still be moving. */
  const onceFree = async (args: () => [string, ...string[]], input?: string) => {
    for (const end = Date.now() + FREE_MS; ; await Bun.sleep(400)) {
      try {
        return void (await hand.do(args(), { input }));
      } catch (e) {
        if (!(e instanceof DeviceError) || !NOT_FREE.test(e.reason) || Date.now() > end) throw e;
        // On an iPhone on its side agent-device looks for what a tap would reach at the wrong place, finds nothing there and refuses.
        if (e.reason === "target_receiver_unconfirmed" && screen.landscape && platformOf(device.device.id) === "ios" && on !== null) {
          at = middleOf(step.on as string, read, readScreen(await hand.do(["snapshot"]))) ?? at;
        }
      }
    }
  };
  /** What the step before brings may not be there yet. */
  const onceThere = async (args: () => [string, ...string[]], input?: string) => {
    try {
      await onceFree(args, input);
    } catch (e) {
      if (on === null || on.startsWith("@") || !(e instanceof DeviceError) || !/not.?found|no.?match|did not match/i.test(`${e.code} ${e.reason} ${e.message}`)) throw e;
      const shown = shownAs(step.on as string, read, readScreen(await hand.do(["snapshot"])));
      if (shown) at = [shown];
      else {
        await hand.do(["wait", on, "5000"]).catch(() => {
          throw e;
        });
      }
      await onceFree(args, input);
    }
  };
  switch (step.do) {
    case "tap": return onceThere(() => ["press", ...target(), ...(step.times === 2 ? ["--double-tap"] : [])]);
    case "hold": return onceThere(() => ["longpress", ...target(), "1000"]);
    case "type":
      if (on !== null && step.add !== true) return onceThere(() => ["fill", ...target(), "--text-stdin"], step.text as string);
      if (on !== null) await onceThere(() => ["press", ...target()]);
      return void (await hand.do(["type", "--", step.text as string]));
    case "key": return void (await hand.do(["keyboard", step.key === "enter" ? "enter" : "dismiss"]));
    case "scroll": return void (await hand.do(["scroll", String(step.to ?? "down"), ...(on === null ? [] : ["--until", on])]));
    case "swipe": return void (await hand.do(["swipe", ...placeOf(step.at), ...placeOf(step.to)]));
    case "back": case "home": return void (await hand.do([step.do]));
    case "turn": {
      const was = screen.landscape;
      await screen.press("turn");
      for (const end = Date.now() + 5000; screen.landscape === was && Date.now() < end; await screen.refresh()) await Bun.sleep(100);
      if (screen.landscape === was) refuse("it did not turn");
      // What is on it turns a moment later, and until then a place is one of the old screen. An app that only knows one way stays as it is.
      for (const end = Date.now() + TURN_MS; Date.now() < end; await Bun.sleep(200)) {
        const { nodes } = readScreen(await hand.do(["snapshot"]));
        const whole = nodes.find((n) => n.rect)?.rect;
        if (whole && whole.width > whole.height === screen.landscape) return;
      }
      return;
    }
    case "answer": return void (await hand.do(["alert", step.accept === true ? "accept" : "dismiss", ...(step.text ? ["--label", step.text as string] : [])]));
    case "set": return running.change(settingsIn(step));
    case "wait": {
      const ms = Math.min(MAX_WAIT_MS, Math.max(0, Number(step.ms ?? WAIT_MS) || 0));
      if (step.text) return void (await hand.do(["wait", "--", "text", step.text as string, String(ms)]));
      if (step.gone) return void (await hand.do(["wait", "absent", targetOf(step.gone as string, undefined, false) ?? refuse("gone must be words on the screen"), String(ms)]));
      return Bun.sleep(step.ms === undefined ? 1000 : ms);
    }
    case "link": return void (await hand.do(["open", step.url as string, "--no-snapshot"]));
    case "restart": return void (await hand.do(["open", apps.get(device.id) ?? refuse(`no app was opened with ${DEVICE_TOOLS.open.name}`), "--relaunch", "--no-snapshot"]));
  }
}

const wordsOf = (s: Step): string => [s.do, s.on, s.at && `at ${String(s.at)}`, s.do === "scroll" || s.do === "swipe" ? s.to && `to ${String(s.to)}` : "", s.key].filter(Boolean).join(" ");

async function act(args: Record<string, unknown>, agent: BrowserAgent): Promise<ToolAnswer> {
  if (!Array.isArray(args.steps) || args.steps.length === 0 || args.steps.length > MAX_STEPS) refuse(`steps must hold 1 to ${MAX_STEPS} steps`);
  const steps = (args.steps as unknown[]).map(parseStep);
  const device = await deviceFor(agent, text(args.device, "device"));
  const close = async (): Promise<void> => {
    await endFilm(device.id);
    device.close();
    lastDevice.delete(agent.speaker.id);
  };
  return patiently(DEVICE_TOOLS.act.name, args, agent, (says) => inTurn(device.id, async () => {
    // One that can't start can be closed, too.
    if (steps[0]!.do === "close") {
      await close();
      return toolText("1. close: done.");
    }
    const used = await use(agent, device, says);
    const done: string[] = [];
    let failed = false;
    const until = Date.now() + STEPS_MS;
    for (const [i, step] of steps.entries()) {
      if (Date.now() > until) {
        done.push(`That took long, so steps ${i + 1} to ${steps.length} were not begun. Ask for them again.`);
        break;
      }
      if (step.do === "close") {
        await close();
        return toolText([...done, `${i + 1}. close: done.`].join("\n"));
      }
      says(`step ${i + 1} of ${steps.length} is done, ${wordsOf(step)}`);
      try {
        await doStep(used, step, i === 0);
        done.push(`${i + 1}. ${wordsOf(step)}: done`);
      } catch (e) {
        failed = true;
        done.push(`${i + 1}. ${wordsOf(step)}: failed, ${(e as Error).message.replace(/\.$/, "")}.`);
        if (i < steps.length - 1) done.push(`Steps ${i + 2} to ${steps.length} were not done.`);
        break;
      } finally {
        device.touched();
      }
    }
    says("it is waited until the screen stands still");
    await used.hand.do(["wait", "stable", "400", "4000"]).catch(() => {});
    return toolText([...done, "", await describe(used)].join("\n"), failed);
  }));
}

// ── videos ──────────────────────────────────────────────────────────────────

/** Devices that are filmed, and how each video ends. */
const filming = new Map<string, () => Promise<string>>();
const endFilm = async (id: string): Promise<void> => void (await filming.get(id)?.().catch(() => {}));

async function record(args: Record<string, unknown>, agent: BrowserAgent): Promise<ToolAnswer> {
  const device = await deviceFor(agent, text(args.device, "device"));
  const called = titleOfDevice(device.device);
  if (args.do === "stop") {
    const end = filming.get(device.id) ?? refuse(`${called} is not being filmed, or its video is already done`);
    return patiently(DEVICE_TOOLS.record.name, args, agent, async (says) => {
      says("the video is made");
      return toolText(await end());
    });
  }
  if (args.do !== "start") refuse("do must be start or stop");
  const label = text(args.label, "label") ?? refuse("label is missing: say in a few words what the video shows");
  const before = await beforeOf(agent, args.before, 1, "mp4");
  return inTurn(device.id, async () => {
    if (filming.has(device.id)) refuse(`${called} is already being filmed`);
    const used = await use(agent, device);
    const file = await newFile(agent, "mp4");
    await used.hand.do(["record", "start", file, "--scope", "device"]);
    device.film(true);
    const make = async (): Promise<string> => {
      stopWatching();
      clearTimeout(full);
      try {
        // Its last picture stands for it.
        const last = await pictureOf(agent, used).catch(() => null);
        await used.hand.do(["record", "stop"], { ms: 5 * 60_000 });
        const facts = mp4Facts(Buffer.from(await Bun.file(file).arrayBuffer()));
        if (!facts) return "The device showed nothing, so there is no video.";
        // Whatever the name says, it is told from its bytes what kind of picture it is.
        if (last) await Bun.write(posterOf(file), last.png).then(() => rm(last.shot.path, { force: true }));
        await tell(agent, { label: inlineText(label, randomHandoffNonce(), 120), url: isIn(device.device), shots: [{ path: file, as: "", ...facts, ...(before[0] && { before: before[0] }) }] });
        return `The video is ${facts.seconds} s long, in ${file}. The user sees it in this conversation.`;
      } finally {
        filming.delete(device.id);
        device.film(false);
      }
    };
    let made: Promise<string> | null = null;
    const end = () => (made ??= unlessGone(agent.who.id, make()));
    const byItself = () => void end().catch((e: Error) => console.warn(`[agetor:devices] a video was lost: ${e.message}`));
    const full = setTimeout(byItself, LONGEST_VIDEO_MS);
    // An agent that forgot it: the video ends with its turn.
    const stopWatching = whenTurnEnds(agent, byItself);
    filming.set(device.id, end);
    return toolText(`${called} is being filmed. Do what the video is to show, then call this with do: "stop". It gets at most ${Math.floor(LONGEST_VIDEO_MS / 1000)} seconds long.`);
  });
}

// ── comments ────────────────────────────────────────────────────────────────

async function comment(args: Record<string, unknown>, agent: BrowserAgent): Promise<ToolAnswer> {
  const { speaker, who } = agent;
  const words = text(args.text, "text") ?? refuse("text is missing: say what is to change");
  if (words.length > PINNED_LENGTH) refuse(`text can have ${PINNED_LENGTH} characters`);
  const device = await deviceFor(agent, text(args.device, "device"));
  return inTurn(device.id, async () => {
    const used = await use(agent, device);
    const name = text(args.on, "on");
    const read = reads.get(device.id) ?? (await readNow(used));
    const node = name === undefined ? null : read.nodes.find((n) => n.ref === name) ?? refuse(`there is no ${name} in what you saw last`);
    const { shot } = await pictureOf(agent, used);
    const place = { ...spotOf(node, read, isIn(device.device), used.screen.size, used.running.perPoint), picture: shot.path };
    if (!(await op("browser.pinComment", [who.id, speaker.id, { by: nameFor(agent), text: words, place, selector: null }]))) refuse(`you have ${MAX_PINNED} comments, which is the most there can be. Put the rest in your answer`);
    commentsChanged(who.id);
    const what = inlineText(place.what, randomHandoffNonce(), 200);
    await tell(agent, { label: what, url: isIn(device.device), comment: words, shots: [shot] });
    return toolText(`Left on ${what}. ${speaker.helperOfTaskId ? "The agent that asked you gets it with your result." : "The step after yours gets it with your handoff: name there the comments that matter most."}`);
  });
}

export function deviceTools(agent: BrowserAgent): McpTool[] {
  const does = (run: typeof open) => safely(run, agent, "device", DeviceError);
  return [
    { ...DEVICE_TOOLS.open, inputSchema: OPEN_ARGS, call: does(open) },
    { ...DEVICE_TOOLS.look, inputSchema: LOOK_ARGS, call: does(look) },
    { ...DEVICE_TOOLS.act, inputSchema: ACT_ARGS, call: does(act) },
    { ...DEVICE_TOOLS.record, inputSchema: RECORD_ARGS, call: does(record) },
    ...(agent.speaker.pipelineParentId ? [{ ...DEVICE_TOOLS.comment, inputSchema: COMMENT_ARGS, call: does(comment) }] : []),
  ];
}
