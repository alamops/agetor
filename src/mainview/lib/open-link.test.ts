import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { BrowserProfile } from "../../shared/browser.ts";
import type { Crew } from "../../shared/crew.ts";
import { api } from "./api.ts";
import * as browser from "./browser.ts";
import * as crews from "./crews.ts";
import { linkMenu, linkProfiles, linksOpenIn, onLinkMenu, onPageUnder, openLinkAs, openLinkOrThrow, type LinkAsked } from "./open-link.ts";

const TASK = { kind: "task", id: "t1" } as const;
const URL_ = "https://example.com/a";

/** What stands over the page: that many dialogs. */
let dialogs = 0;
let here: string[] = [];
let over: string[] = [];
let own: string[] = [];
let undo: (() => void)[] = [];

beforeEach(() => {
  dialogs = 0;
  here = [];
  over = [];
  own = [];
  const g = globalThis as { document?: unknown };
  const had = g.document;
  g.document = { querySelectorAll: () => ({ length: dialogs }) };
  const spies = [
    spyOn(api, "setPreference").mockResolvedValue(undefined as never),
    spyOn(api, "browserFound").mockResolvedValue(false),
    spyOn(api, "openExternal").mockImplementation(async (url) => (own.push(url), { opened: true, url })),
    spyOn(browser, "browserPlace").mockReturnValue({ owner: TASK, crewId: "c1", beside: true }),
    spyOn(browser, "openInBrowser").mockImplementation((_, link) => void here.push(link.profile ? `${link.url} as ${link.profile}` : link.url)),
    spyOn(browser, "openInWindow").mockImplementation((place, link) => void over.push(`${place.owner.id}: ${link.url}${link.profile ? ` as ${link.profile}` : ""}`)),
  ];
  undo = [() => void (g.document = had), ...spies.map((s) => () => s.mockRestore())];
});
afterEach(() => {
  linksOpenIn.choose("agetor");
  for (const fn of undo) fn();
});

const went = async (url: string, click?: { metaKey: boolean; ctrlKey: boolean }) => {
  here = [];
  over = [];
  own = [];
  await openLinkOrThrow(url, click);
  return here.length ? "here" : over.length ? "over" : own.length ? "own" : "nowhere";
};

describe("where a web link opens", () => {
  // First: once a Chrome was found it isn't asked for again.
  test("in the user's own browser while there is no Chrome, or the core can't tell", async () => {
    expect(await went(URL_)).toBe("own");
    spyOn(api, "browserFound").mockRejectedValue(new Error("offline"));
    expect(await went(URL_)).toBe("own");
    spyOn(api, "browserFound").mockResolvedValue(true);
    expect(await went(URL_)).toBe("here");
  });

  test("beside what is on the screen, unless the click, the setting or the address says otherwise", async () => {
    expect(await went(URL_, { metaKey: false, ctrlKey: false })).toBe("here");
    expect(await went(URL_, { metaKey: true, ctrlKey: true })).toBe("own");
    expect(await went("mailto:a@example.com")).toBe("own");
    linksOpenIn.choose("own");
    expect(await went(URL_)).toBe("own");
  });

  test("in a window over a dialog, but beside under the one that makes way", async () => {
    dialogs = 1;
    expect(await went(URL_)).toBe("over");
    expect(over).toEqual([`t1: ${URL_}`]);
    let free = false;
    const back = onPageUnder(() => free);
    expect(await went(URL_)).toBe("over");
    free = true;
    expect(await went(URL_)).toBe("here");
    dialogs = 2;
    expect(await went(URL_)).toBe("over");
    dialogs = 1;
    back();
    expect(await went(URL_)).toBe("over");
    expect(await went(URL_, { metaKey: true, ctrlKey: true })).toBe("own");
  });

  test("in the window on a screen without a panel, with or without a task, and in the one that is open", async () => {
    const place = spyOn(browser, "browserPlace").mockReturnValue({ owner: TASK, crewId: "c1", beside: false });
    expect(await went(URL_)).toBe("over");
    expect(over).toEqual([`t1: ${URL_}`]);
    place.mockReturnValue(null);
    expect(await went(URL_)).toBe("over");
    expect(over).toEqual([`null: ${URL_}`]);
    undo.push(((s) => () => s.mockRestore())(spyOn(browser, "browserInWindow").mockReturnValue({ owner: { kind: "crew", id: "c2" }, crewId: "c2", beside: true })));
    expect(await went(URL_)).toBe("over");
    expect(over).toEqual([`c2: ${URL_}`]);
  });

  test("a link that opens nowhere is an error the user can read", async () => {
    linksOpenIn.choose("own");
    spyOn(api, "openExternal").mockResolvedValue({ opened: false, url: URL_ });
    expect(openLinkOrThrow(URL_)).rejects.toThrow("The system did not open this link.");
  });
});

describe("the menu of a link", () => {
  const MAIN = { id: "main", name: "Main", color: "blue", agents: "ask" } as BrowserProfile;

  test("has the profiles once there is a Chrome, with the project's default", async () => {
    spyOn(api, "browserFound").mockResolvedValue(true);
    undo.push(...[spyOn(api, "browserProfiles").mockResolvedValue([MAIN]), spyOn(crews, "crewNow").mockReturnValue({ browserProfile: "p2" } as Crew)].map((s) => () => s.mockRestore()));
    expect(await linkProfiles(URL_)).toEqual({ profiles: [MAIN], standard: "p2" });
    spyOn(crews, "crewNow").mockReturnValue(undefined);
    expect((await linkProfiles(URL_))?.standard).toBe("main");
    expect(await linkProfiles("mailto:a@example.com")).toBeNull();
    dialogs = 1;
    spyOn(browser, "browserPlace").mockReturnValue(null);
    expect((await linkProfiles(URL_))?.standard).toBe("main");
  });

  test("opens with the profile that was chosen, and never in the user's own browser instead", () => {
    linksOpenIn.choose("own");
    openLinkAs(URL_, "p2");
    expect(here).toEqual([`${URL_} as p2`]);
    dialogs = 1;
    openLinkAs(URL_, "p2");
    expect(here).toHaveLength(1);
    expect(over).toEqual([`t1: ${URL_} as p2`]);
    expect(own).toEqual([]);
  });

  test("comes at the pointer or below the link, and not over a selection that goes beyond it", () => {
    let selected = "";
    const g = globalThis as { window?: unknown };
    const had = g.window;
    g.window = { getSelection: () => ({ toString: () => selected, containsNode: () => true }) };
    const asked: LinkAsked[] = [];
    undo.push(() => void (g.window = had), onLinkMenu((link) => void asked.push(link)));
    const press = (clientX: number, clientY: number, url = URL_) => {
      let taken = false;
      const link = { textContent: "the\nreport", getBoundingClientRect: () => ({ left: 5, bottom: 6 }) } as unknown as Element;
      linkMenu(url)({ clientX, clientY, preventDefault: () => void (taken = true), stopPropagation: () => {}, currentTarget: link });
      return taken;
    };
    expect(press(1, 2)).toBe(true);
    expect(press(0, 0)).toBe(true);
    expect(asked).toEqual([{ url: URL_, x: 1, y: 2 }, { url: URL_, x: 5, y: 6 }]);
    // What WebKit selects by itself on a right-click.
    selected = "report";
    expect(press(1, 2)).toBe(true);
    selected = "the report";
    expect(press(1, 2)).toBe(true);
    selected = "see the report first";
    expect(press(1, 2)).toBe(false);
    selected = "";
    expect(press(1, 2, "mailto:a@example.com")).toBe(false);
    expect(asked).toHaveLength(4);
  });
});
