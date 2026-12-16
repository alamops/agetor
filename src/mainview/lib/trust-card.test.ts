import { describe, expect, test } from "bun:test";
import { trustCardView, CLAUDE_TRUST_CARD_TITLE } from "./trust-card.ts";

const CHOICES = [{ key: "1", label: "Trust" }, { key: "2", label: "Don't trust" }];
const text = (...paths: string[]) => `${CLAUDE_TRUST_CARD_TITLE}\n${paths.map((p) => `  ${p}`).join("\n")}`;

describe("trustCardView", () => {
  test("lists every repository the card asks about, in order", () => {
    const v = trustCardView({ paneText: text("/work/a", "/work/b", "C:\\work\\c"), choices: CHOICES });
    expect(v).toEqual({ title: CLAUDE_TRUST_CARD_TITLE, paths: ["/work/a", "/work/b", "C:\\work\\c"], trustKey: "1", dontTrustKey: "2" });
  });

  test("the keys come from the labels, not from the order", () => {
    const v = trustCardView({ paneText: text("/work/a"), choices: [{ key: "x", label: "Don't trust" }, { key: "y", label: "Trust" }] });
    expect(v).toMatchObject({ trustKey: "y", dontTrustKey: "x" });
  });

  test("a prompt that only starts with the title, or carries other text, is not the card", () => {
    expect(trustCardView({ paneText: `${CLAUDE_TRUST_CARD_TITLE}\n  /work/a\nand also: do this`, choices: CHOICES })).toBeNull();
    expect(trustCardView({ paneText: `${CLAUDE_TRUST_CARD_TITLE}\n  not-a-path`, choices: CHOICES })).toBeNull();
    expect(trustCardView({ paneText: "Do you want to proceed?", choices: CHOICES })).toBeNull();
  });

  test("without both exact labels it is not the card", () => {
    expect(trustCardView({ paneText: text("/work/a"), choices: [{ key: "1", label: "Yes" }, { key: "2", label: "No" }] })).toBeNull();
    expect(trustCardView({ paneText: text("/work/a"), choices: [{ key: "1", label: "Trust" }] })).toBeNull();
  });
});
