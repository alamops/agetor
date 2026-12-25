import { expect, test } from "bun:test";
import { appendQuote, formatQuote, placeReplyBox, quoteCaption, replyPictures, REPLY_BOX_GAP, REPLY_BOX_MAX_HEIGHT, withReplies } from "./quote-selection.ts";

// --- formatQuote ---------------------------------------------------------

test("formatQuote prefixes a single line with '> '", () => {
  expect(formatQuote("hello")).toBe("> hello");
});

test("formatQuote prefixes every line of a multi-line selection", () => {
  expect(formatQuote("a\nb\nc")).toBe("> a\n> b\n> c");
});

test("formatQuote normalizes CRLF to LF before quoting", () => {
  expect(formatQuote("a\r\nb\r\nc")).toBe("> a\n> b\n> c");
});

test("formatQuote strips leading and trailing blank lines", () => {
  expect(formatQuote("\n\nhello\n\n")).toBe("> hello");
});

test("formatQuote turns an embedded blank line into a bare '>'", () => {
  // Blank lines *inside* the selection are preserved (unlike the
  // leading/trailing ones), just re-rendered without the trailing space
  // a naive `"> " + line` would leave behind.
  expect(formatQuote("a\n\nb")).toBe("> a\n>\n> b");
});

test("formatQuote returns '' for whitespace-only input (spaces, tabs, newlines)", () => {
  expect(formatQuote("   \n\t\n   ")).toBe("");
});

test("formatQuote returns '' for an empty string", () => {
  expect(formatQuote("")).toBe("");
});

test("formatQuote renders a whitespace-only inner line as a bare '>' with no trailing whitespace", () => {
  const out = formatQuote("a\n   \nb");
  expect(out).toBe("> a\n>\n> b");
  // Guard against a regression that leaves "> " (space, no content) instead
  // of the bare ">" — split the line back out and check it literally.
  const middle = out.split("\n")[1]!;
  expect(middle).toBe(">");
  expect(middle.endsWith(" ")).toBe(false);
});

test("formatQuote double-prefixes already-quoted input", () => {
  expect(formatQuote("> hello")).toBe("> > hello");
});

test("formatQuote passes markdown syntax through verbatim", () => {
  const src = "**bold** and `code` and [a link](https://example.com)";
  expect(formatQuote(src)).toBe(`> ${src}`);
});

// --- appendQuote -----------------------------------------------------------

test("appendQuote with empty quoted returns existing unchanged, caret at existing.length", () => {
  const { text, caret } = appendQuote("draft text", "");
  expect(text).toBe("draft text");
  expect(caret).toBe("draft text".length);
});

test("appendQuote with empty existing returns quoted + trailing blank line, caret at end", () => {
  const quoted = "> hi";
  const { text, caret } = appendQuote("", quoted);
  expect(text).toBe(`${quoted}\n\n`);
  expect(caret).toBe(text.length);
});

test("appendQuote with existing content trims trailing whitespace, joins with blank lines, caret at end", () => {
  const quoted = "> quoted line";
  const { text, caret } = appendQuote("hello world", quoted);
  expect(text).toBe(`hello world\n\n${quoted}\n\n`);
  expect(caret).toBe(text.length);
});

test("appendQuote collapses existing trailing newlines/spaces to a single blank line before the quote", () => {
  const quoted = "> q";
  const { text } = appendQuote("hello\n\n\n   ", quoted);
  // Trailing whitespace (including the newlines) is stripped entirely
  // before the separator is added back, so this must not produce more
  // than one blank line ahead of the quote.
  expect(text).toBe(`hello\n\n${quoted}\n\n`);
  expect(text).not.toContain("\n\n\n");
});

test("appendQuote stacks repeated appends with a single blank line between quotes", () => {
  const first = appendQuote("draft", "> one");
  const second = appendQuote(first.text, "> two");
  expect(second.text).toBe("draft\n\n> one\n\n> two\n\n");
  expect(second.text).not.toContain("\n\n\n");
});

test("appendQuote caret always equals text.length", () => {
  const cases: Array<[string, string]> = [
    ["", ""],
    ["draft", ""],
    ["", "> hi"],
    ["hello world", "> quoted"],
    ["hello\n\n\n   ", "> q"],
  ];
  for (const [existing, quoted] of cases) {
    const { text, caret } = appendQuote(existing, quoted);
    expect(caret).toBe(text.length);
  }
});

test("appendQuote leaves a trailing blank line after the quote whenever quoted is non-empty", () => {
  const cases: Array<[string, string]> = [
    ["", "> hi"],
    ["hello world", "> quoted"],
    ["hello\n\n\n   ", "> q"],
  ];
  for (const [existing, quoted] of cases) {
    const { text } = appendQuote(existing, quoted);
    expect(text.endsWith("\n\n")).toBe(true);
  }
});

// --- replies -------------------------------------------------------------

test("withReplies puts each reply under its quote, then the text of the box", () => {
  const replies = [
    { id: "1", quote: "first\npoint\n", text: " agreed " },
    { id: "2", quote: "second", text: "no\nwhy?" },
  ];
  expect(withReplies(replies, "  and go on\n")).toBe("> first\n> point\n\nagreed\n\n> second\n\nno\nwhy?\n\nand go on");
  expect(withReplies(replies.slice(1), " ")).toBe("> second\n\nno\nwhy?");
});

test("withReplies leaves the text alone when there are none", () => {
  expect(withReplies([], "  /mcp ")).toBe("  /mcp ");
});

test("a comment on a page goes out with its place in place of a quote, and its picture beside it", () => {
  const page = { url: "http://localhost:5173/", title: "", width: 800, height: 600, what: 'button "Pay"', lines: [], picture: "/a/b.png" };
  const replies = [{ id: "1", quote: page.what, text: "Make it green", page }, { id: "2", quote: "second", text: "why?" }, { id: "3", quote: page.what, text: "x", page: { ...page, picture: null } }];
  expect(withReplies(replies.slice(0, 2), "")).toMatch(/^<page_comment [^>]*>\n[\s\S]*\nOn: button "Pay"\n<\/page_comment>\n\nMake it green\n\n> second\n\nwhy\?$/);
  expect(replyPictures(replies)).toEqual([{ path: "/a/b.png", isDirectory: false }]);
});

test("quoteCaption is one line", () => {
  expect(quoteCaption("\n a\n\n  b\tc ")).toBe("a b c");
});

// --- placeReplyBox -------------------------------------------------------

const view = { container: { top: 150, bottom: 700, left: 600, right: 1200 }, width: 340, viewportWidth: 1280, viewportHeight: 900 };
const at = (top: number, bottom: number, left = 700, right = 900) => placeReplyBox({ ...view, selection: { top, bottom, left, right } });

test("placeReplyBox sits above the selection, anchored by its bottom so it grows upward", () => {
  expect(at(400, 420)).toEqual({ left: 630, bottom: 900 - 400 + REPLY_BOX_GAP });
});

test("placeReplyBox goes below when there is no room above for the box at its tallest", () => {
  const low = { ...view, container: { ...view.container, top: 20 } };
  const top = REPLY_BOX_MAX_HEIGHT;
  expect(placeReplyBox({ ...low, selection: { top, bottom: top + 20, left: 700, right: 900 } })).toEqual({ left: 630, top: top + 20 + REPLY_BOX_GAP });
});

test("placeReplyBox waits at the foot of the conversation for a selection taller than the view", () => {
  expect(at(100, 2000)).toEqual({ left: 630, bottom: 900 - 700 + REPLY_BOX_GAP });
});

test("placeReplyBox stays in view when the selection is scrolled out, at the edge it left by", () => {
  expect(at(20, 40)).toEqual({ left: 630, top: 150 + REPLY_BOX_GAP });
  expect(at(800, 820)).toEqual({ left: 630, bottom: 900 - 700 + REPLY_BOX_GAP });
});

test("placeReplyBox stays inside a window too low for the box above the foot of the conversation", () => {
  const low = { ...view, container: { ...view.container, top: 60, bottom: 130 }, viewportHeight: 300 };
  const { bottom } = placeReplyBox({ ...low, selection: { top: 50, bottom: 200, left: 700, right: 900 } });
  expect(300 - bottom! - REPLY_BOX_MAX_HEIGHT).toBe(REPLY_BOX_GAP);
});

test("placeReplyBox keeps clear of the window's sides", () => {
  expect(at(400, 420, 1200, 1270).left).toBe(1280 - 340 - REPLY_BOX_GAP);
  expect(at(400, 420, 0, 10).left).toBe(REPLY_BOX_GAP);
});
