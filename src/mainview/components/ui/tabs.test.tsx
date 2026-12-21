// Contract of the tab list. `bun test` has no DOM: the markup is checked as static HTML, and the keyboard by calling the
// handlers of the element tree `Tabs` returns, with stand-ins for the buttons its refs would hold.
import { describe, expect, test } from "bun:test";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TabPanel, Tabs, tabKeyTarget, type TabsProps } from "./tabs.tsx";

const ITEMS = [
  { value: "one", label: "One", testId: "t-one" },
  { value: "two", label: "Two", badge: 3 },
  { value: "three", label: "Three", disabled: true },
  { value: "four", label: "Four" },
];
const base = (over: Partial<TabsProps> = {}): TabsProps => ({ id: "x", value: "one", onChange: () => {}, items: ITEMS, "aria-label": "Sections", ...over });
const buttons = (html: string): string[] => html.match(/<button[^>]*>/g) ?? [];

describe("tabKeyTarget", () => {
  test("moves along its own axis only, wraps and skips a disabled tab", () => {
    const rows: Array<[string, "horizontal" | "vertical", number, number | null]> = [
      ["ArrowRight", "horizontal", 0, 1],
      ["ArrowRight", "horizontal", 1, 3],
      ["ArrowRight", "horizontal", 3, 0],
      ["ArrowLeft", "horizontal", 0, 3],
      ["ArrowLeft", "horizontal", 3, 1],
      ["ArrowDown", "horizontal", 0, null],
      ["ArrowDown", "vertical", 1, 3],
      ["ArrowUp", "vertical", 0, 3],
      ["ArrowRight", "vertical", 0, null],
      ["Home", "vertical", 3, 0],
      ["End", "horizontal", 0, 3],
      ["Enter", "horizontal", 0, null],
    ];
    for (const [key, orientation, from, to] of rows) {
      expect({ key, orientation, from, to: tabKeyTarget(key, orientation, ITEMS, from) }).toEqual({ key, orientation, from, to });
    }
  });
  test("Home and End skip a disabled first and last tab, and with nothing enabled no key moves", () => {
    const ends = [{ disabled: true }, {}, {}, { disabled: true }];
    expect(tabKeyTarget("Home", "horizontal", ends, 2)).toBe(1);
    expect(tabKeyTarget("End", "horizontal", ends, 1)).toBe(2);
    for (const key of ["ArrowRight", "ArrowLeft", "Home", "End"]) expect(tabKeyTarget(key, "horizontal", [{ disabled: true }], 0)).toBeNull();
  });
});

describe("Tabs", () => {
  test("a named tablist whose selected tab alone is aria-selected, tabbable and names its panel", () => {
    const html = renderToStaticMarkup(<Tabs {...base({ value: "two", orientation: "vertical", testId: "list" })} />);
    expect(html).toMatch(/^<div role="tablist" aria-label="Sections" aria-orientation="vertical" data-testid="list"/);
    const tabs = buttons(html);
    expect(tabs).toHaveLength(4);
    for (const t of tabs) expect(t).toContain('role="tab"');
    for (const t of tabs) expect(t).toContain('type="button"');
    expect(tabs.map((t) => /aria-selected="(\w+)"/.exec(t)![1])).toEqual(["false", "true", "false", "false"]);
    expect(tabs.map((t) => /tabindex="(-?\d)"/.exec(t)![1])).toEqual(["-1", "0", "-1", "-1"]);
    expect(tabs.map((t) => /aria-controls="([^"]+)"/.exec(t)?.[1])).toEqual([undefined, "x-panel-two", undefined, undefined]);
    expect(tabs[2]).toContain('disabled=""');
    expect(html).toContain(">3</span>");
  });
  test("with nothing selected the first enabled tab is still reachable", () => {
    const items = [{ value: "a", label: "A", disabled: true }, { value: "b", label: "B" }];
    const tabs = buttons(renderToStaticMarkup(<Tabs {...base({ value: "gone", items })} />));
    expect(tabs.map((t) => /tabindex="(-?\d)"/.exec(t)![1])).toEqual(["-1", "0"]);
    expect(tabs.join()).not.toContain('aria-selected="true"');
  });
  test("the label and the badge are read apart, and a tab without a badge is read as its label", () => {
    const html = renderToStaticMarkup(<Tabs {...base()} />);
    const names = html.split("</button>").slice(0, -1).map((b) => b.replace(/<[^>]*>/g, ""));
    expect(names).toEqual(["One", "Two, 3", "Three", "Four"]);
    expect(html).toContain('<span class="sr-only">, </span>');
  });
  test("a zero badge shows; no badge leaves no empty one", () => {
    expect(renderToStaticMarkup(<Tabs {...base({ items: [{ value: "one", label: "One", badge: 0 }] })} />)).toContain(">0</span>");
    expect(renderToStaticMarkup(<Tabs {...base({ items: [{ value: "one", label: "One" }] })} />)).not.toContain("text-2xs");
  });

  /** The tabs' elements, with a stand-in behind each ref that records being focused. */
  function live(over: Partial<TabsProps>) {
    const focused: number[] = [];
    const chosen: string[] = [];
    let tabs: ReactElement<Record<string, any>>[] = [];
    const Probe = () => {
      const tree = Tabs(base({ onChange: (v) => chosen.push(v), ...over }));
      tabs = tree.props.children;
      tabs.forEach((t, i) => t.props.ref({ focus: () => focused.push(i) }));
      return tree;
    };
    renderToStaticMarkup(<Probe />);
    const press = (i: number, key: string, mods: object = {}) => {
      let prevented = false;
      tabs[i]!.props.onKeyDown({ key, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, preventDefault: () => (prevented = true), ...mods });
      return prevented;
    };
    return { focused, chosen, press, click: (i: number) => tabs[i]!.props.onClick() };
  }
  test("an arrow key focuses and selects the next enabled tab", () => {
    const t = live({ value: "two", orientation: "vertical" });
    expect(t.press(1, "ArrowDown")).toBe(true);
    expect(t.focused).toEqual([3]);
    expect(t.chosen).toEqual(["four"]);
  });
  test("other keys and shortcuts are left alone", () => {
    const t = live({ value: "two" });
    expect(t.press(1, "ArrowDown")).toBe(false);
    expect(t.press(1, "ArrowRight", { metaKey: true })).toBe(false);
    expect(t.press(1, "Escape")).toBe(false);
    expect([t.focused, t.chosen]).toEqual([[], []]);
    expect(t.press(1, "ArrowRight")).toBe(true); // the same handler does act on its own key
  });
  test("a click selects, and neither a click nor a key re-selects the current tab", () => {
    const t = live({ value: "one" });
    t.click(0);
    t.press(1, "Home");
    expect(t.chosen).toEqual([]);
    expect(t.focused).toEqual([0]);
    t.click(1);
    expect(t.chosen).toEqual(["two"]);
  });
});

describe("TabPanel", () => {
  test("is the panel its tab names, labelled by that tab and reachable by keyboard", () => {
    const tab = buttons(renderToStaticMarkup(<Tabs {...base()} />))[0]!;
    const panel = renderToStaticMarkup(<TabPanel tabsId="x" value="one" data-testid="p">body</TabPanel>);
    expect(panel).toContain('role="tabpanel"');
    expect(panel).toContain(`id="${/aria-controls="([^"]+)"/.exec(tab)![1]}"`);
    expect(panel).toContain(`aria-labelledby="${/ id="([^"]+)"/.exec(tab)![1]}"`);
    expect(panel).toContain('tabindex="0"');
    expect(panel).toContain("body");
  });
});
