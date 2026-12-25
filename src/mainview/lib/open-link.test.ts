import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { api } from "./api.ts";
import * as browser from "./browser.ts";
import { linksOpenIn, onPageUnder, openLinkOrThrow } from "./open-link.ts";

const TASK = { kind: "task", id: "t1" } as const;
const URL_ = "https://example.com/a";

/** What stands over the page: that many dialogs. */
let dialogs = 0;
let here: string[] = [];
let own: string[] = [];
let undo: (() => void)[] = [];

beforeEach(() => {
  dialogs = 0;
  here = [];
  own = [];
  const g = globalThis as { document?: unknown };
  const had = g.document;
  g.document = { querySelectorAll: () => ({ length: dialogs }) };
  const spies = [
    spyOn(api, "setPreference").mockResolvedValue(undefined as never),
    spyOn(api, "browserFound").mockResolvedValue(false),
    spyOn(api, "openExternal").mockImplementation(async (url) => (own.push(url), { opened: true, url })),
    spyOn(browser, "browserPlace").mockReturnValue(TASK),
    spyOn(browser, "openInBrowser").mockImplementation((_, url) => void here.push(url)),
  ];
  undo = [() => void (g.document = had), ...spies.map((s) => () => s.mockRestore())];
});
afterEach(() => {
  linksOpenIn.choose("agetor");
  for (const fn of undo) fn();
});

const went = async (url: string, click?: { metaKey: boolean; ctrlKey: boolean }) => {
  here = [];
  own = [];
  await openLinkOrThrow(url, click);
  return here.length ? "here" : own.length ? "own" : "nowhere";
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
    linksOpenIn.choose("agetor");
    spyOn(browser, "browserPlace").mockReturnValue(null);
    expect(await went(URL_)).toBe("own");
  });

  test("not under a dialog, but under the one that makes way", async () => {
    dialogs = 1;
    expect(await went(URL_)).toBe("own");
    let free = false;
    const back = onPageUnder(() => free);
    expect(await went(URL_)).toBe("own");
    free = true;
    expect(await went(URL_)).toBe("here");
    dialogs = 2;
    expect(await went(URL_)).toBe("own");
    dialogs = 1;
    back();
    expect(await went(URL_)).toBe("own");
  });

  test("a link that opens nowhere is an error the user can read", async () => {
    dialogs = 1;
    spyOn(api, "openExternal").mockResolvedValue({ opened: false, url: URL_ });
    expect(openLinkOrThrow(URL_)).rejects.toThrow("The system did not open this link.");
  });
});
