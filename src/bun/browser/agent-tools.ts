/**
 * The browser as tools for an agent (docs/architecture/browser.md#agents).
 * Its tabs are those of its task, or of its project for an orchestrator, so
 * the user sees them in the panel. It works in incognito; one of the user's
 * profiles it gets only when they said so.
 */
import { copyFile } from "node:fs/promises";
import path from "node:path";
import { BROWSER_LIMITS, type BrowserProfile, browserUrl, INCOGNITO, isPrivateHost, MAIN_PROFILE } from "../../shared/browser.ts";
import { BROWSER_TOOLS, type BrowserShot, posterOf } from "../../shared/browser-tools.ts";
import { MAX_PINNED, PINNED_LENGTH } from "../../shared/page-comment.ts";
import { inlineText, randomHandoffNonce } from "../../shared/pipeline.ts";
import { countResults, failedStep, isFailed, type WebTestAsk, type WebTestResult } from "../../shared/web-tests.ts";
import { type McpTool, toolText, type ToolAnswer } from "../agent-mcp.ts";
import { browser as saved, op } from "../db-async.ts";
import { unlessGone } from "./agent-access.ts";
import { ANSWER_MS, askUser, beforeOf, type BrowserAgent, fenced, inTurn, isAsking, isRecord, listOf, nameFor, newFile, pngSize, refuse, safely, tell, text, whenTurnEnds } from "./agent-common.ts";
import { doStep, MAX_WAIT_MS, type Step, StepError } from "./hand.ts";
import { clipLines, OUTLINE_CHARS, readOutline } from "./outline.ts";
import type { LivePage, PageView } from "./page.ts";
import { LONGEST_VIDEO_MS } from "./recorder.ts";
import { type AgentTab, agentTabs, commentsChanged, openAgentTab } from "./tabs.ts";
import { runningTests, startTests, TestsError, testsOf } from "./test-run.ts";

const SIZES: Record<string, PageView> = {
  phone: { width: 390, height: 844, scale: 2, mobile: true },
  tablet: { width: 820, height: 1180, scale: 1, mobile: true },
  desktop: { width: 1440, height: 900, scale: 1 },
};
const MAX_STEPS = 25;
const MAX_SHOTS = 6;
/** Longer sides cost an agent more and show it nothing more. */
const PICTURE_EDGE = 1400;
/** No step is begun after this: some harnesses give up on a tool after a minute. */
const STEPS_MS = 25_000;

/** On this computer or in this network: it can't have been written by just anybody. */
const isLocalAddress = (url: string): boolean => isPrivateHost(new URL(url).hostname);

// ── whose accounts ──────────────────────────────────────────────────────────

const mayUse = async ({ who }: BrowserAgent, profile: BrowserProfile): Promise<boolean> =>
  profile.agents === "always" || (profile.agents === "ask" && (await saved.isGranted(who.id, profile.id)));

/** Profiles the user said no to, by task. Only an agent that names the user's page asks again. */
const declined = new Set<string>();
const profileKey = (profile: BrowserProfile): string => `browser-profile:${profile.id}`;

/** Asks the user for one of their profiles, once for each task. Null: they have not answered yet. What a yes means comes first: an address can be long. */
function askForProfile(agent: BrowserAgent, profile: BrowserProfile, why: string, no: string): Promise<boolean | null> {
  const { who } = agent;
  const id = `${who.id}:${profile.id}`;
  return askUser(agent, {
    key: profileKey(profile),
    title: `Use your browser profile “${profile.name}”`,
    more: `The agent can then see every page you have open here in this profile, and do what you can on the sites where it is signed in.\n${why}`,
    yes: "Allow for this task",
    no,
  }, () => {
    declined.delete(id);
    return op("browser.grant", [who.id, profile.id]);
  }, () => declined.add(id));
}

/** The profile an agent named, once it may use it. */
async function profileFor(agent: BrowserAgent, name: string | undefined, url: string): Promise<string> {
  if (!name || name.toLowerCase() === INCOGNITO) return INCOGNITO;
  const all = await saved.profiles();
  const profile = all.find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (!profile || profile.agents === "never") {
    const open = all.filter((p) => p.agents !== "never").map((p) => `"${p.name}"`);
    return refuse(`${profile ? `the user keeps "${profile.name}" from agents` : `there is no profile "${name}"`}. ${open.length ? `There ${open.length === 1 ? "is" : "are"} ${open.join(", ")}. ` : ""}Without one you work in incognito`);
  }
  if (await mayUse(agent, profile)) return profile.id;
  const answer = await askForProfile(agent, profile, `To open ${url}`, "Stay in incognito");
  if (answer === null) return refuse(`the user has not answered yet whether you may use "${profile.name}". The question stays open: do something else, or work in incognito, and call this again later`);
  return answer ? profile.id : refuse(`the user does not want you to use "${profile.name}". Work in incognito`);
}

// ── tabs ────────────────────────────────────────────────────────────────────

/** The tab an agent used last, for a call that names none. */
const lastTab = new Map<string, string>();
/** Something that is done on a page. In a video of it there is time to see what came of it. */
const filmed = (page: LivePage, work: () => Promise<void>): Promise<void> => page.recorder?.during(work().then(() => Bun.sleep(500))) ?? work();

const nameOf = (tab: { id: string }): string => tab.id.slice(0, 6);

/** One of its owner's tabs. `kept`: the profile it is in, which the agent was not given. */
interface OwnersTab {
  tab: AgentTab;
  kept: BrowserProfile | null;
}

async function tabsOf(agent: BrowserAgent): Promise<OwnersTab[]> {
  const profiles = new Map<string, BrowserProfile | null>([[INCOGNITO, null]]);
  for (const p of await saved.profiles()) profiles.set(p.id, (await mayUse(agent, p)) ? null : p);
  return (await agentTabs(agent.owner)).flatMap((tab) => {
    const kept = profiles.get(tab.profile);
    return tab.url && kept !== undefined ? [{ tab, kept }] : [];
  });
}

const seenOf = (tabs: OwnersTab[]): AgentTab[] => tabs.filter((t) => !t.kept).map((t) => t.tab);
/** The tabs it may see: those in incognito, and those with a profile it was given. */
const visibleTabs = async (agent: BrowserAgent): Promise<AgentTab[]> => seenOf(await tabsOf(agent));

/** The name of the page the user has open, for an agent that can't know the one of its tab. */
const USERS = "user";
/** The user's tab an agent asked for last. */
const askedFor = new Map<string, string>();

/** `asks`: the user is asked to share the page they have open, when it is that one. */
async function tabFor(agent: BrowserAgent, name: string | undefined, asks = false): Promise<AgentTab> {
  const { id } = agent.speaker;
  const all = await tabsOf(agent);
  const seen = seenOf(all);
  const names = seen.map(nameOf).join(", ");
  const last = lastTab.get(id);
  let tab: AgentTab | undefined;
  if (name === USERS || (name === undefined && seen.length === 0)) tab = await usersTab(agent, all, asks, name === USERS);
  else if (name !== undefined) tab = seen.find((t) => t.id.startsWith(name)) ?? refuse(`there is no tab ${name}${names && `. Open are ${names}`}`);
  else {
    // Only a look goes to a page of the user by itself: nothing is done on one that wasn't named or looked at.
    tab = seen.find((t) => t.id === last) ?? (asks ? seen.find((t) => t.id === askedFor.get(id)) : undefined);
    // Nor on another one in the place of the last.
    if (!tab && last !== undefined) refuse(`the tab you used last was closed or is not shared with you any more. Open are ${names}: name one with tab`);
    tab ??= asks ? (seen.find((t) => t.isShown) ?? seen.at(-1)) : (seen.findLast((t) => t.isAgents) ?? refuse(`no page of yours is open. The user has ${names}: name one with tab, or use ${BROWSER_TOOLS.open.name}`));
  }
  if (!tab) return refuse(`no page is open: use ${BROWSER_TOOLS.open.name} first`);
  if (askedFor.get(id) === tab.id) askedFor.delete(id);
  lastTab.set(id, tab.id);
  return tab;
}

/** The page the user has open themselves, once they said that the agent may see it. `again`: also after a no. */
async function usersTab(agent: BrowserAgent, all: OwnersTab[], asks: boolean, again: boolean): Promise<AgentTab | undefined> {
  const { speaker, who } = agent;
  const theirs = all.filter((t) => !t.tab.isAgents);
  // The one a card names, until it was looked at. Else the one of theirs they look at, whatever its profile says: a question about another one would puzzle them.
  const found = all.find((t) => t.tab.id === askedFor.get(speaker.id) && (!t.kept || isAsking(agent, profileKey(t.kept))))
    ?? theirs.find((t) => t.tab.isShown) ?? theirs.findLast((t) => t.kept?.agents !== "never") ?? theirs.at(-1)
    ?? all.find((t) => t.tab.isShown) ?? all.at(-1);
  if (!found?.kept) return found?.tab;
  const { tab, kept: profile } = found;
  const open = `the user has a page open in their browser profile "${profile.name}", but it is not shared with you`;
  const own = `${BROWSER_TOOLS.open.name} opens a page of your own, in incognito`;
  const isNo = `${open}: they said no. Ask again only when they want you to see it, with tab: "${USERS}". ${own}`;
  if (profile.agents === "never") refuse(`${open}: they keep this profile from agents. ${own}`);
  if (!asks) refuse(`${open}. ${BROWSER_TOOLS.look.name} with tab: "${USERS}" asks them for it, and ${own}`);
  if (!again && declined.has(`${who.id}:${profile.id}`)) refuse(isNo);
  askedFor.set(speaker.id, tab.id);
  // Only the site: the rest of an address can hold what is the user's, and others than the user can read a card.
  const { host } = new URL(tab.url);
  const answer = await askForProfile(agent, profile, `It asks to look at a page you have open${host && ` on ${host}`}.`, "Don't share");
  if (answer === null) refuse(`${open} yet: they have not answered whether you may see it. The question stays open: do something else, and later call this again with tab: "${USERS}"`);
  askedFor.delete(speaker.id);
  if (!answer) refuse(declined.has(`${who.id}:${profile.id}`) ? isNo : `${open}: the question went away without an answer. Call this again with tab: "${USERS}" to ask once more`);
  // Closed or moved to another profile while they were asked.
  return (await visibleTabs(agent)).find((t) => t.id === tab.id) ?? refuse("the user shared the page, but it is not open any more");
}

/** Said with a look at one page while the user looks at another one of their own. */
async function elsewhere(agent: BrowserAgent, tab: AgentTab): Promise<string[]> {
  const other = (await tabsOf(agent)).find((t) => t.tab.isShown && !t.tab.isAgents && t.tab.id !== tab.id);
  if (!other || other.kept?.agents === "never") return [];
  return [`The user has another page on the screen. To see that one, call this with tab: "${USERS}"${other.kept ? ": they are asked first" : ""}.`];
}

// ── what is answered ────────────────────────────────────────────────────────

const PROBLEMS: Record<string, string> = { load: "The page did not load", certificate: "The certificate of this address isn't trusted", crashed: "The page crashed", "no-browser": "The browser did not start", window: "The user has this profile open in a Chrome window. It can be used here again when they are done there" };

/** Where a page is now, and what it waits for. */
function headOf(tab: AgentTab, page: LivePage): string[] {
  const { url, title, problem } = page.state;
  const { ask } = page;
  const nonce = randomHandoffNonce();
  return [
    `Tab ${nameOf(tab)}: ${inlineText(title, nonce) || "(no title)"}`,
    `Address: ${inlineText(url, nonce, 1000)}`,
    ...(problem ? [`${PROBLEMS[problem.kind]}${"code" in problem ? `: ${problem.code}` : ""}.`] : []),
    ...(page.state.checksHuman ? ["The site shows a check that somebody is a person in place of the page. It is not for you to pass: go on without this page, or tell the user, who can pass it."] : []),
    ...(page.loadedNothing ? [`${inlineText(page.loadedNothing, nonce, 1000)} led to no page: it may be a download, which this browser refuses.`] : []),
    ...(ask?.kind === "dialog" ? [`The page asks (${ask.type}) and does nothing else until it is answered with the step answer. ${fenced(ask.message.slice(0, 1000))}`] : []),
    ...(ask?.kind === "files" ? ["The page asks for a file: use the step files, without on."] : []),
  ];
}

/** Whether the words of this page wait for the user's trust, said with them. */
const noteOf = async (agent: BrowserAgent, page: LivePage): Promise<string | null> =>
  agent.outside && page.state.url && !isLocalAddress(page.state.url) ? agent.outside.read(page.state.url) : null;

async function describe(agent: BrowserAgent, tab: AgentTab, page: LivePage, element: number | null = null): Promise<string> {
  // Before any of its words are handed out, those of its title and of what it asks too.
  const note = await noteOf(agent, page);
  if (page.state.problem) return [note, ...headOf(tab, page)].filter(Boolean).join("\n");
  const lines = page.isAsking ? null : await page.unlessAsking(readOutline(page, element));
  const head = headOf(tab, page);
  if (!lines) return [note, ...head].filter(Boolean).join("\n");
  const wrong = page.problems.filter((p) => p.kind !== "warning").length;
  return [
    ...(note ? [note] : []),
    ...head,
    ...(wrong ? [`Errors and failed requests since it loaded: ${wrong}. See them with what: ["log"].`] : []),
    lines.length ? fenced(clipLines(lines, OUTLINE_CHARS)) : "The page is empty.",
  ].join("\n");
}

// ── what it leaves for the user ─────────────────────────────────────────────

// ── the tools ───────────────────────────────────────────────────────────────

const TAB_ARG = { type: "string", description: "Which tab, by the name it was answered with. Omit for the one you used last. user: the page the user has open." };

const OPEN_ARGS = {
  type: "object",
  properties: {
    url: { type: "string", description: "A web address, such as http://localhost:3000/checkout." },
    tab: { type: "string", description: "Go there in this tab. Omit to open a new one." },
    profile: { type: "string", description: "Only to work with accounts the user is signed in to: the name of one of their browser profiles. The user is asked for each. Omit for incognito, which starts empty." },
    size: { type: "string", enum: [...Object.keys(SIZES), "panel"], description: "Keep the page at the size of a phone, a tablet or a desktop from now on. panel: as large as the user's panel, which is how it starts." },
  },
  required: ["url"],
};

const LOOK_ARGS = {
  type: "object",
  properties: {
    tab: TAB_ARG,
    what: { type: "array", items: { type: "string", enum: ["page", "picture", "log"] }, description: "page: the text and controls, each control with a name such as e12. picture: what it looks like. log: errors, warnings and failed requests. Omit for page." },
    on: { type: "string", description: "Only one element and what is in it: its name, such as e12, or a CSS selector." },
    whole: { type: "boolean", description: "The picture shows the whole page, not only what fits on the screen." },
    sizes: { type: "array", items: { type: "string", enum: Object.keys(SIZES) }, description: "One picture for each of these sizes." },
    themes: { type: "array", items: { type: "string", enum: ["light", "dark"] }, description: "One picture for each of these." },
    label: { type: "string", maxLength: 120, description: "What the picture shows, for the user, in a few words." },
    before: { type: "array", items: { type: "string" }, description: "Earlier pictures to compare with, by their files, one for each this takes, in the same order. The user sees them side by side as before and after." },
  },
};

const RECORD_ARGS = {
  type: "object",
  properties: {
    do: { type: "string", enum: ["start", "stop"] },
    tab: TAB_ARG,
    label: { type: "string", maxLength: 120, description: "start: what the video shows, for the user, in a few words." },
    before: { type: "string", description: "start: the file of an earlier video. The user sees the two side by side as before and after." },
  },
  required: ["do"],
};

const COMMENT_ARGS = {
  type: "object",
  properties: {
    tab: TAB_ARG,
    on: { type: "string", description: "The element it is about: its name, such as e12, or a CSS selector. Omit for the whole page." },
    text: { type: "string", maxLength: PINNED_LENGTH, description: "What is wrong there and what it should be." },
  },
  required: ["text"],
};

const TEST_ARGS = {
  type: "object",
  properties: {
    config: { type: "string", description: "Which e2e.config file, from the top of the task's folder. Only needed when there are several." },
    file: { type: "string", description: "Only the tests of this file, from the top of the task's folder." },
    line: { type: "integer", minimum: 1, description: "Only the test that begins on this line of the file." },
    failed: { type: "boolean", description: "Only the tests that failed when they last ran." },
  },
};

const on = { type: "string", description: "The element: its name, such as e12, or a CSS selector." };
const ACT_ARGS = {
  type: "object",
  properties: {
    tab: TAB_ARG,
    steps: {
      type: "array",
      minItems: 1,
      maxItems: MAX_STEPS,
      items: {
        type: "object",
        properties: {
          do: { type: "string", enum: ["click", "type", "press", "choose", "hover", "drag", "scroll", "files", "answer", "wait", "back", "forward", "reload", "close"] },
          on,
          to: { type: "string", description: "drag: the element to drop it on." },
          text: { type: "string", description: "type: what to write; it replaces what is in the field. wait: a text to wait for. answer: what to write into the page's question." },
          add: { type: "boolean", description: "type: write behind what is there instead." },
          key: { type: "string", description: "press: Enter, Escape, ArrowDown, a, Control+K." },
          option: { type: ["string", "array"], items: { type: "string" }, description: "choose: what the option in the list says, or several." },
          button: { type: "string", enum: ["left", "right"] },
          times: { type: "integer", minimum: 1, maximum: 3, description: "click: 2 for a double click." },
          keys: { type: "string", description: "click: keys held meanwhile, such as Shift." },
          by: { type: "integer", description: "scroll: how many pixels down, or up when negative. Omit with on to bring an element into view." },
          paths: { type: "array", items: { type: "string" }, description: "files: absolute paths of the files to pick." },
          accept: { type: "boolean", description: "answer: true for OK, false for Cancel." },
          gone: { type: "string", description: "wait: a text that is to go away." },
          ms: { type: "integer", minimum: 0, maximum: MAX_WAIT_MS, description: "wait: at most this long, or exactly this long without a text." },
        },
        required: ["do"],
      },
    },
  },
  required: ["steps"],
};

async function open(args: Record<string, unknown>, agent: BrowserAgent): Promise<ToolAnswer> {
  const url = browserUrl(text(args.url, "url") ?? "") ?? refuse("url must be a web address, with http:// or https://");
  const held = isLocalAddress(url) ? null : await agent.outside?.held(url);
  if (held) refuse(held);
  const size = text(args.size, "size");
  if (size !== undefined && size !== "panel" && !SIZES[size]) refuse(`size must be one of ${Object.keys(SIZES).join(", ")}, panel`);
  const named = text(args.tab, "tab");
  let tab: AgentTab;
  if (named === undefined) {
    const profile = await profileFor(agent, text(args.profile, "profile"), url);
    tab = (await openAgentTab(agent.owner, url, profile)) ?? refuse(`there can be ${BROWSER_LIMITS.tabs} tabs: close one with the step close, or go there in one with tab`);
  } else {
    if (args.profile !== undefined) refuse("a tab keeps its profile: omit tab to open a new one");
    tab = await tabFor(agent, named);
  }
  lastTab.set(agent.speaker.id, tab.id);
  return inTurn(tab.id, async () => {
    const page = await tab.page();
    await tab.drive(async () => {
      if (size !== undefined) await page.unlessAsking(page.setSize(SIZES[size] ?? null));
      if (named !== undefined) await filmed(page, async () => {
        await page.unlessAsking(page.go(url));
        await page.settled();
      });
      else await page.settled();
    });
    return toolText(await describe(agent, tab, page));
  });
}

async function look(args: Record<string, unknown>, agent: BrowserAgent): Promise<ToolAnswer> {
  const what = listOf(args.what, "what", ["page", "picture", "log"]);
  const sizes = listOf(args.sizes, "sizes", Object.keys(SIZES));
  const themes = listOf(args.themes, "themes", ["light", "dark"]) as ("light" | "dark")[];
  if (what.length === 0) what.push(sizes.length || themes.length || args.whole === true ? "picture" : "page");
  const tab = await tabFor(agent, text(args.tab, "tab"), true);
  return inTurn(tab.id, async () => {
    const page = await tab.page();
    await page.settled();
    const { url } = page.state;
    const name = text(args.on, "on");
    let element: number | null = null;
    if (name !== undefined) {
      element = await page.unlessAsking(page.find(name).catch(() => null));
      if (element === null && !page.isAsking) refuse(`there is no ${name} on the page now`);
    }
    const content: ToolAnswer["content"] = [];
    const say = (t: string) => content.push({ type: "text", text: t });
    for (const line of await elsewhere(agent, tab)) say(line);
    if (what.includes("page")) say(await describe(agent, tab, page, element));
    else say([await noteOf(agent, page), ...headOf(tab, page)].filter(Boolean).join("\n"));
    if (what.includes("log")) say(page.problems.length ? fenced(page.problems.map((p) => `- ${p.kind}: ${p.text.replace(/\s*\n\s*/g, " / ")}`).join("\n")) : "No errors, warnings or failed requests since it loaded.");
    if (what.includes("picture")) {
      if (page.state.problem) refuse("there is no page to take a picture of");
      const wanted = (sizes.length ? sizes : [null]).flatMap((s) => (themes.length ? themes : [null]).map((t) => ({ size: s, theme: t })));
      if (wanted.length > MAX_SHOTS) refuse(`at most ${MAX_SHOTS} pictures at once`);
      const label = inlineText(text(args.label, "label") ?? page.state.title ?? "", randomHandoffNonce(), 120) || "A page";
      const before = await beforeOf(agent, args.before, wanted.length, "png");
      const shots: BrowserShot[] = [];
      for (const { size, theme } of wanted) {
        const got = await page.picture({ ...(size ? { view: SIZES[size] } : {}), ...(theme ? { theme } : {}), ...(element !== null ? { element } : {}), whole: args.whole === true, longest: PICTURE_EDGE });
        if (!got) refuse("the page asks something: answer it first");
        const as = [size, theme].filter(Boolean).join(", ");
        const file = await newFile(agent, "png");
        await Bun.write(file, got!.png);
        const other = before[shots.length];
        shots.push({ path: file, as: as && as[0]!.toUpperCase() + as.slice(1), width: got!.width, height: got!.height, ...(other ? { before: other } : {}) });
        say(`${as || "Picture"}, ${got!.width} × ${got!.height}, in ${file}`);
        content.push({ type: "image", data: got!.small.toString("base64"), mimeType: "image/jpeg" });
      }
      await tell(agent, { label, url: page.state.url, shots });
    }
    // The user can go on to another site in it meanwhile.
    const note = page.state.url === url ? null : await noteOf(agent, page);
    if (note) content.unshift({ type: "text", text: note });
    return { content, isError: false };
  });
}

/** Only that each step has what it needs: whether it can be done, the page tells. */
function parseStep(raw: unknown, i: number): Step | { do: "close" } {
  const at = `step ${i + 1}`;
  if (!isRecord(raw)) return refuse(`${at} must be an object`);
  const has = (...names: string[]) => {
    for (const n of names) if (raw[n] === undefined || raw[n] === null || raw[n] === "") refuse(`${at} (${String(raw.do)}) needs ${n}`);
  };
  for (const n of ["on", "to", "text", "key", "keys", "gone"]) if (raw[n] !== undefined && raw[n] !== null && typeof raw[n] !== "string") refuse(`${n} in ${at} must be text`);
  for (const n of ["times", "by", "ms"]) if (raw[n] !== undefined && raw[n] !== null && !Number.isFinite(raw[n])) refuse(`${n} in ${at} must be a number`);
  const step = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== null)) as unknown as Step;
  switch (raw.do) {
    case "click": has("on"); return { ...step, times: Math.min(3, Math.max(1, Math.trunc(Number(raw.times ?? 1)))), button: raw.button === "right" ? "right" : "left" } as Step;
    case "hover": has("on"); return step;
    case "drag": has("on", "to"); return step;
    case "type": if (typeof raw.text !== "string") refuse(`${at} (type) needs text`); return step;
    case "press": has("key"); return step;
    case "choose": has("on", "option"); if ([raw.option].flat().some((o) => typeof o !== "string")) refuse(`option in ${at} must be text`); return step;
    case "files":
      if (!Array.isArray(raw.paths) || raw.paths.length === 0 || raw.paths.some((p) => typeof p !== "string" || !path.isAbsolute(p))) refuse(`${at} (files) needs paths, absolute ones`);
      return step;
    case "answer": if (typeof raw.accept !== "boolean") refuse(`${at} (answer) needs accept`); return step;
    case "scroll": case "wait": case "back": case "forward": case "reload": return step;
    case "close": return { do: "close" };
    default: return refuse(`${at} has no known do`);
  }
}

// ── videos ──────────────────────────────────────────────────────────────────

/** Tabs that are filmed, and how each video ends. */
const filming = new Map<string, () => Promise<string>>();

async function record(args: Record<string, unknown>, agent: BrowserAgent): Promise<ToolAnswer> {
  const named = text(args.tab, "tab");
  if (args.do === "stop") {
    // Its tab can be closed by now, and the video then ended with it.
    const id = [...filming.keys()].find((t) => (named === undefined ? t === lastTab.get(agent.speaker.id) : t.startsWith(named))) ?? (await tabFor(agent, named)).id;
    return toolText(await (filming.get(id) ?? refuse(`tab ${nameOf({ id })} is not being filmed, or its video is already done`))());
  }
  if (args.do !== "start") refuse("do must be start or stop");
  const label = text(args.label, "label") ?? refuse("label is missing: say in a few words what the video shows");
  const before = await beforeOf(agent, args.before, 1, "mp4");
  const tab = await tabFor(agent, named);
  return inTurn(tab.id, async () => {
    if (filming.has(tab.id)) refuse(`tab ${nameOf(tab)} is already being filmed`);
    const page = await tab.page();
    if (page.state.problem) refuse("there is no page to film");
    await page.settled();
    const url = page.state.url;
    const recorder = await tab.record();
    const make = async (): Promise<string> => {
      stopWatching();
      filming.delete(tab.id);
      const video = await recorder.stop().finally(() => page.record(null).catch(() => {}));
      if (!video) return "The page showed nothing, so there is no video.";
      const file = await newFile(agent, "mp4");
      await Promise.all([Bun.write(file, video.mp4), Bun.write(posterOf(file), video.poster)]);
      await tell(agent, { label: inlineText(label, randomHandoffNonce(), 120), url, shots: [{ path: file, as: "", width: video.width, height: video.height, seconds: video.seconds, ...(before[0] ? { before: before[0] } : {}) }] });
      return `The video is ${video.seconds} s long, in ${file}. The user sees it in this conversation.`;
    };
    let made: Promise<string> | null = null;
    const end = () => (made ??= unlessGone(agent.who.id, make()));
    const byItself = () => void end().catch((e: Error) => console.warn(`[agetor:browser] a video was lost: ${e.message}`));
    recorder.onOver = byItself;
    // An agent that forgot it: the video ends with its turn.
    const stopWatching = whenTurnEnds(agent, byItself);
    filming.set(tab.id, end);
    return toolText(`Tab ${nameOf(tab)} is being filmed. Do what the video is to show, then call this with do: "stop". It gets at most ${LONGEST_VIDEO_MS / 60_000} minutes long.`);
  });
}

// ── comments ────────────────────────────────────────────────────────────────

async function comment(args: Record<string, unknown>, agent: BrowserAgent): Promise<ToolAnswer> {
  const { speaker, who } = agent;
  const words = text(args.text, "text") ?? refuse("text is missing: say what is to change");
  if (words.length > PINNED_LENGTH) refuse(`text can have ${PINNED_LENGTH} characters`);
  const tab = await tabFor(agent, text(args.tab, "tab"));
  return inTurn(tab.id, async () => {
    const page = await tab.page();
    await page.settled();
    if (page.isAsking || page.state.problem) refuse("there is no page to comment on now");
    const name = text(args.on, "on");
    const asks = () => refuse("the page asks something: answer it first");
    const node = name === undefined ? null : ((await page.unlessAsking(page.find(name).catch(() => null))) ?? (page.isAsking ? asks() : refuse(`there is no ${name} on the page now`)));
    const marked = (await page.unlessAsking(page.mark(node).catch(() => refuse(`${name} can't be commented on. Take what is around it`)))) ?? asks();
    const { spot, selector, png } = marked;
    const picture = png ? await newFile(agent, "png") : null;
    if (picture) await Bun.write(picture, Buffer.from(png!, "base64"));
    const by = nameFor(agent);
    if (!(await op("browser.pinComment", [who.id, speaker.id, { by, text: words, place: { ...spot, picture }, selector }]))) refuse(`you have ${MAX_PINNED} comments on pages, which is the most there can be. Put the rest in your answer`);
    commentsChanged(who.id);
    const size = png ? pngSize(Buffer.from(png, "base64")) : null;
    await tell(agent, { label: inlineText(spot.what, randomHandoffNonce(), 200), url: spot.url, comment: words, shots: picture ? [{ path: picture, as: "", ...size! }] : [] });
    return toolText(`Pinned on ${inlineText(spot.what, randomHandoffNonce(), 200)}. ${speaker.helperOfTaskId ? "The agent that asked you gets it with your result." : "The step after yours gets it with your handoff: name there the comments that matter most."}`);
  });
}

// ── the project's tests ─────────────────────────────────────────────────────

/** Runs that were still going when the agent was answered: the next call is about them, unless it asks for another one after they ended. */
const owed = new Map<string, { since: number; asked: string }>();
const MAX_FAILED = 10;

async function runTests(args: Record<string, unknown>, agent: BrowserAgent): Promise<ToolAnswer> {
  const { speaker, who } = agent;
  const by = nameFor(agent);
  const asked = JSON.stringify([args.config, args.file, args.line, args.failed]);
  const wanted = owed.get(speaker.id);
  let run = runningTests(who.id);
  if (run && wanted?.since !== run.run.startedAt) refuse(`${run.run.by === null ? "the user" : "another agent"} is running tests here now. Try again when that is over`);
  const isLate = !run && wanted !== undefined && (wanted.asked === asked || asked === "[null,null,null,null]");
  if (!run && !isLate) {
    owed.delete(speaker.id);
    try {
      await startTests(who, await askFor(args, agent), { by, at: speaker });
    } catch (e) {
      if (e instanceof TestsError) refuse(e.message.replace(/\.$/, ""));
      throw e;
    }
    run = runningTests(who.id);
    if (run) owed.set(speaker.id, { since: run.run.startedAt, asked });
  }
  if (run && (await Promise.race([run.over.then(() => true), Bun.sleep(ANSWER_MS).then(() => false)])) === false) {
    const { done, says } = run.run;
    return toolText(`The tests are still running: ${done.length} done, ${done.filter((d) => !d.ok).length} failed so far.${says ? ` It says: ${says}` : ""}\nCall ${BROWSER_TOOLS.test.name} again to wait for the rest.`);
  }
  const since = owed.get(speaker.id)?.since ?? 0;
  owed.delete(speaker.id);
  const report = await reportTests(agent, since);
  // The project can have changed since.
  return isLate ? { ...report, content: [{ type: "text", text: `Of the run that was still going when you asked last. It has ended. Call ${BROWSER_TOOLS.test.name} again to run them now.` }, ...report.content] } : report;
}

async function askFor(args: Record<string, unknown>, { who, speaker }: BrowserAgent): Promise<WebTestAsk> {
  const { suites } = await testsOf(speaker);
  const { results } = await testsOf(who);
  const file = text(args.file, "file");
  const named = text(args.config, "config") ?? suites.find((s) => file && s.tests.some((t) => t.file === file))?.config;
  if (!named && suites.length > 1) refuse(`config is missing. There are ${suites.map((s) => s.config).join(", ")}`);
  const config = named ?? suites[0]?.config ?? refuse("there is no e2e.config in this task's folder");
  if (args.failed === true) {
    const failed = results.filter((r) => r.config === config && isFailed(r.status) && (!file || r.file === file));
    if (failed.length === 0) refuse("no test failed when they last ran");
    return { config, only: failed.map((r) => ({ file: r.file, line: r.line })) };
  }
  if (args.line !== undefined && (!file || !Number.isInteger(args.line) || (args.line as number) < 1)) refuse("line must be a line of file");
  return { config, only: file ? [{ file, ...(args.line === undefined ? {} : { line: args.line as number }) }] : null };
}

async function reportTests(agent: BrowserAgent, since: number): Promise<ToolAnswer> {
  const { results, last } = await testsOf(agent.who);
  if (!last || last.at < since) return toolText("The run was given up.", true);
  if (last.stopped) return toolText("The user stopped the tests. Ask before you run them again.", true);
  const ran = results.filter((r) => r.config === last.config && r.at >= last.at);
  const { passed, failed, skipped } = countResults(ran);
  const problem = last.problem ? `\n${last.problem}` : "";
  if (ran.length === 0) return toolText(`No test ran.${problem}`, true);
  const label = [`${passed} passed`, `${failed} failed`, ...(skipped ? [`${skipped} skipped`] : [])].join(", ");
  const bad = ran.filter((r) => isFailed(r.status));
  const shots: BrowserShot[] = [];
  for (const r of bad) if (shots.length < MAX_SHOTS) shots.push(...(await shotsOf(agent, r)));
  await tell(agent, { label: `Ran ${ran.length === 1 ? "a test" : `${ran.length} tests`}: ${label}`, url: last.config, shots, tests: true });
  return toolText([
    `${label}, in ${Math.round(last.ms / 1000)} s.${problem}`,
    ...bad.slice(0, MAX_FAILED).map((r) => [
      "", `${r.title.join(" > ")} (${r.device ?? r.target}), ${r.file}:${r.line}: ${r.status}`,
      ...(failedStep(r) ? [`Step: ${failedStep(r)!.label}`] : []),
      ...(r.error ? [`${r.error.message}${r.error.file ? `\nat ${r.error.file}:${r.error.line}` : ""}`] : []),
      ...(r.url ? [`${r.device ? "In" : "On the page"} ${r.url}`] : []),
      ...(r.picture ? [`Picture: ${r.picture.path}`] : []),
      ...(r.video ? [`Video: ${r.video.path}`] : []),
    ].join("\n")),
    ...(bad.length > MAX_FAILED ? [`And ${bad.length - MAX_FAILED} more that failed.`] : []),
  ].join("\n"));
}

/** Copies, because the next run replaces those of the task. */
async function shotsOf(agent: BrowserAgent, { title, picture, video }: WebTestResult): Promise<BrowserShot[]> {
  const as = title.at(-1)!.slice(0, 80);
  const copied: BrowserShot[] = [];
  for (const [kind, shot] of [["png", picture], ["mp4", video]] as const) {
    if (!shot) continue;
    const file = await newFile(agent, kind);
    // Gone when the user runs them again meanwhile. Not every video has a picture that stands for it.
    if (!(await copyFile(shot.path, file).then(() => true, () => false))) continue;
    if (kind === "mp4") await copyFile(posterOf(shot.path), posterOf(file)).catch(() => {});
    copied.push({ ...shot, path: file, as });
  }
  return copied;
}

const wordsOf = (s: Step | { do: "close" }): string => ["do" in s ? s.do : "", "on" in s && s.on, "key" in s && s.key, "option" in s && JSON.stringify(s.option)].filter(Boolean).join(" ");

async function act(args: Record<string, unknown>, agent: BrowserAgent): Promise<ToolAnswer> {
  if (!Array.isArray(args.steps) || args.steps.length === 0 || args.steps.length > MAX_STEPS) refuse(`steps must hold 1 to ${MAX_STEPS} steps`);
  const steps = (args.steps as unknown[]).map(parseStep);
  const tab = await tabFor(agent, text(args.tab, "tab"));
  return inTurn(tab.id, async () => {
    const page = await tab.page();
    const before = new Set((await agentTabs(agent.owner)).map((t) => t.id));
    const done: string[] = [];
    let failed = false;
    const until = Date.now() + STEPS_MS;
    if (page.isNew) await page.settled();
    for (const [i, step] of steps.entries()) {
      if (Date.now() > until) {
        done.push(`That took long, so steps ${i + 1} to ${steps.length} were not begun. Ask for them again.`);
        break;
      }
      if (step.do === "close") {
        tab.close();
        lastTab.delete(agent.speaker.id);
        return toolText([...done, `${i + 1}. close: done. Tab ${nameOf(tab)} is gone.`].join("\n"));
      }
      try {
        await tab.drive(() => filmed(page, () => doStep(page, step)));
        done.push(`${i + 1}. ${wordsOf(step)}: done`);
      } catch (e) {
        failed = true;
        done.push(`${i + 1}. ${wordsOf(step)}: failed, ${inlineText(e instanceof StepError ? e.message : `the page refused (${(e as Error).message})`, randomHandoffNonce(), 2000)}.`);
        if (i < steps.length - 1) done.push(`Steps ${i + 2} to ${steps.length} were not done.`);
        break;
      }
    }
    // A page it opened becomes the tab beside this one.
    const opened = (await visibleTabs(agent)).filter((t) => !before.has(t.id));
    const gone = !(await agentTabs(agent.owner)).some((t) => t.id === tab.id);
    if (gone) return toolText([...done, `Tab ${nameOf(tab)} closed itself.`].join("\n"), failed);
    return toolText([...done, ...opened.map((t) => `It opened tab ${nameOf(t)}: ${inlineText(t.url, randomHandoffNonce(), 1000)}`), "", await describe(agent, tab, page)].join("\n"), failed);
  });
}

export function browserTools(agent: BrowserAgent): McpTool[] {
  const does = (run: typeof open) => safely(run, agent, "browser", StepError);
  return [
    { ...BROWSER_TOOLS.open, inputSchema: OPEN_ARGS, call: does(open) },
    { ...BROWSER_TOOLS.look, inputSchema: LOOK_ARGS, call: does(look) },
    ...(agent.looksOnly ? [] : [{ ...BROWSER_TOOLS.act, inputSchema: ACT_ARGS, call: does(act) }, { ...BROWSER_TOOLS.record, inputSchema: RECORD_ARGS, call: does(record) }]),
    ...(agent.tests ? [{ ...BROWSER_TOOLS.test, inputSchema: TEST_ARGS, call: does(runTests) }] : []),
    ...(agent.speaker.pipelineParentId ? [{ ...BROWSER_TOOLS.comment, inputSchema: COMMENT_ARGS, call: does(comment) }] : []),
  ];
}
