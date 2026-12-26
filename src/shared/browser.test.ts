import { expect, test } from "bun:test";
import { addressFrom, browserUrl, packBrowserFrame, parseBrowserOwner, shownAddress, tabLabel, unpackBrowserFrame } from "./browser.ts";

test("what is typed becomes an address, or a search", () => {
  for (const [typed, url] of [
    ["localhost:5173", "http://localhost:5173/"],
    [" localhost/a b ", "https://www.google.com/search?q=localhost%2Fa%20b"],
    ["127.0.0.1:80/x?y#z", "http://127.0.0.1/x?y#z"],
    ["[::1]:3000", "http://[::1]:3000/"],
    ["app.localhost:3000/a", "http://app.localhost:3000/a"],
    ["192.168.1.4:8080", "http://192.168.1.4:8080/"],
    ["devbox:8080", "http://devbox:8080/"],
    ["mac.local", "http://mac.local/"],
    ["example.com", "https://example.com/"],
    ["example.com/pay?a=1", "https://example.com/pay?a=1"],
    ["HTTP://Example.com", "http://example.com/"],
    ["how to center a div", "https://www.google.com/search?q=how%20to%20center%20a%20div"],
    ["react", "https://www.google.com/search?q=react"],
    ["what is 1.5", "https://www.google.com/search?q=what%20is%201.5"],
  ] as const) expect([typed, addressFrom(typed)]).toEqual([typed, url]);
});

test("only web pages open", () => {
  for (const typed of ["", "  ", "file:///etc/passwd", "javascript:alert(1)", "chrome://settings", "data:text/html,x", "about:blank"]) expect([typed, addressFrom(typed)]).toEqual([typed, null]);
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "ftp://a.b", "nope", `https://a.b/${"x".repeat(5000)}`]) expect(browserUrl(url)).toBeNull();
});

test("an address is shown without what goes without saying", () => {
  expect(shownAddress("http://localhost:5173/")).toBe("localhost:5173");
  expect(shownAddress("https://example.com/a/")).toBe("example.com/a/");
  expect(shownAddress("")).toBe("");
  expect(tabLabel({ title: " ", url: "https://example.com/" })).toBe("example.com");
  expect(tabLabel({ title: "", url: "" })).toBe("New tab");
});

test("a picture travels with its tab and size", () => {
  const image = new Uint8Array([1, 2, 3, 255]);
  const packed = packBrowserFrame({ tab: "täb", width: 1440, height: 900, turn: 1, image });
  expect(unpackBrowserFrame(packed.buffer)).toEqual({ tab: "täb", width: 1440, height: 900, turn: 1, image });
});

test("an owner is a task, a project, or the tasks without one", () => {
  expect(parseBrowserOwner({ kind: "task", id: "a", more: 1 })).toEqual({ kind: "task", id: "a" });
  expect(parseBrowserOwner({ kind: "crew", id: null })).toEqual({ kind: "crew", id: null });
  for (const bad of [null, 1, {}, { kind: "task", id: null }, { kind: "task", id: "" }, { kind: "x", id: "a" }, { kind: "crew" }]) expect(parseBrowserOwner(bad)).toBeNull();
});
