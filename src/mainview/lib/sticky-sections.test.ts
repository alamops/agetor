import { describe, expect, test } from "bun:test";
import { groupStickySections, stickySectionKeys, type StickyItem } from "./sticky-sections.ts";

describe("groupStickySections", () => {
  test("preamble, then one section per visible user message", () => {
    const items: StickyItem<string>[] = [
      { kind: "body", key: "k0", nodes: ["status"] },
      { kind: "turn", key: "k1", header: "U1" },
      { kind: "body", key: "k2", nodes: ["a1"] },
      { kind: "cards", ids: ["c1"], nodes: ["card1"] },
      { kind: "turn", key: "k3", header: "U2" },
      { kind: "body", key: "k4", nodes: ["a2"] },
      { kind: "cards", ids: ["c2"], nodes: ["card2"] },
    ];
    expect(groupStickySections(items)).toEqual([
      { key: "k0", header: null, body: ["status"], firstItemKey: "k0" },
      { key: "k1", header: "U1", body: ["a1", "card1"], firstItemKey: "k1" },
      { key: "k3", header: "U2", body: ["a2", "card2"], firstItemKey: "k3" },
    ]);
  });

  test("a hidden user message (renders nothing) does not open a headerless section (N4)", () => {
    const items: StickyItem<string>[] = [
      { kind: "turn", key: "k1", header: "U1" },
      { kind: "body", key: "k2", nodes: ["a1", "swap-divider"] },
      // The hidden continuation the swap sends on the next account.
      { kind: "cards", ids: ["c1"], nodes: ["int"] },
      { kind: "turn", key: "k3", header: null },
      { kind: "body", key: "k4", nodes: ["a2"] },
    ];
    expect(groupStickySections(items)).toEqual([
      { key: "k1", header: "U1", body: ["a1", "swap-divider", "int", "a2"], firstItemKey: "k1" },
    ]);
  });

  test("a hidden first message keeps the preamble headerless and keyed", () => {
    const items: StickyItem<string>[] = [
      { kind: "turn", key: "k0", header: null },
      { kind: "body", key: "k1", nodes: ["a1"] },
    ];
    expect(groupStickySections(items)).toEqual([{ key: "k0", header: null, body: ["a1"], firstItemKey: "k0" }]);
  });

  test("nothing renders nothing", () => {
    expect(groupStickySections<string>([])).toEqual([]);
  });

  const body = (n: number): StickyItem<string> => ({ kind: "body", key: `k${n}`, nodes: [`a${n}`] });
  const turn = (n: number): StickyItem<string> => ({ kind: "turn", key: `k${n}`, header: `U${n}` });
  const card = (id: string): StickyItem<string> => ({ kind: "cards", ids: [id], nodes: [id] });
  /** Group a sequence of windows the way the panel does, render after render. */
  const keysOf = (windows: StickyItem<string>[][]): string[][] => {
    let previous: ReadonlyMap<string, string> = new Map();
    return windows.map((items) => {
      const sections = groupStickySections(items, previous);
      previous = stickySectionKeys(items, sections);
      return sections.map((s) => s.key);
    });
  };

  describe("the section of an open card keeps its key", () => {
    test("when every message comes back with another key, and when the card is gone after that", () => {
      expect(keysOf([
        [turn(1), body(2), card("c"), body(3), turn(4), body(5)],
        [turn(11), body(12), card("c"), body(13), turn(14), body(15)],
        [turn(11), body(12), body(13), turn(14), body(15)],
      ])).toEqual([["k1", "k4"], ["k1", "k14"], ["k1", "k14"]]);
    });

    test("when it lands in another section, whose neighbor then has another key, and keeps that one", () => {
      const moved = [turn(1), body(2), turn(4), card("c"), body(5)];
      expect(keysOf([[turn(1), body(2), card("c"), turn(4), body(5)], moved, moved]))
        .toEqual([["k1", "k4"], ["k1~", "k1"], ["k1~", "k1"]]);
    });

    test("while no message is loaded, and with none before it", () => {
      expect(keysOf([
        [turn(1), card("c")],
        [card("c")],
        [card("c"), turn(8), body(9)],
        [body(7), card("c"), turn(8), body(9)],
      ])).toEqual([["k1"], ["k1"], ["k1", "k8"], ["k1", "k8"]]);
    });
  });

  describe("the headerless section keeps its key", () => {
    test("while the front is trimmed", () => {
      expect(keysOf([
        [body(1), body(2), body(3), turn(4), body(5)],
        [body(2), body(3), turn(4), body(5)],
        [body(3), turn(4), body(5), body(6)],
      ])).toEqual([["k1", "k4"], ["k1", "k4"], ["k1", "k4"]]);
    });

    test("when the trim takes the turn's own message", () => {
      expect(keysOf([
        [turn(1), body(2), body(3), turn(4), body(5)],
        [body(3), turn(4), body(5)],
        // The whole first turn is gone: the next one is still itself.
        [turn(4), body(5)],
        [body(5), body(6)],
      ])).toEqual([["k1", "k4"], ["k1", "k4"], ["k4"], ["k4"]]);
    });

    test("when \"Load earlier\" puts rows, or the message itself, back in front", () => {
      expect(keysOf([
        [body(5), body(6)],
        [body(3), body(4), body(5), body(6)],
      ])).toEqual([["k5"], ["k5"]]);
      expect(keysOf([
        [turn(4), body(5), body(6)],
        [body(6)],
        [body(3), turn(4), body(5), body(6)],
      ])).toEqual([["k4"], ["k4"], ["k3", "k4"]]);
    });

    test("never shares a key with a headed section", () => {
      const previous = new Map([["k2", "k4"]]);
      const sections = groupStickySections([body(2), turn(4)], previous);
      expect(sections.map((s) => s.key)).toEqual(["k2", "k4"]);
    });
  });
});
