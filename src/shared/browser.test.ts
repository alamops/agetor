import { expect, test } from "bun:test";
import { addressFrom, browserUrl, isPrivateHost, packBrowserFrame, parseBrowserOwner, problemText, shownAddress, tabLabel, unpackBrowserFrame } from "./browser.ts";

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
    ["10.example.com", "https://10.example.com/"],
    ["[2001:db8::1]", "https://[2001:db8::1]/"],
    ["example.com", "https://example.com/"],
    ["example.com/pay?a=1", "https://example.com/pay?a=1"],
    ["HTTP://Example.com", "http://example.com/"],
    ["how to center a div", "https://www.google.com/search?q=how%20to%20center%20a%20div"],
    ["react", "https://www.google.com/search?q=react"],
    ["site:example.com receipts", "https://www.google.com/search?q=site%3Aexample.com%20receipts"],
    ["error: port in use", "https://www.google.com/search?q=error%3A%20port%20in%20use"],
    ["TypeError:x", "https://www.google.com/search?q=TypeError%3Ax"],
    ["what is 1.5", "https://www.google.com/search?q=what%20is%201.5"],
  ] as const) expect([typed, addressFrom(typed)]).toEqual([typed, url]);
});

test("only web pages open", () => {
  for (const typed of ["", "  ", "file:///etc/passwd", "javascript:alert(1)", "chrome://settings", "data:text/html,x", "about:blank", "mailto:a@b.c", "ftp://a.b", "myapp://open"]) expect([typed, addressFrom(typed)]).toEqual([typed, null]);
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "ftp://a.b", "nope", `https://a.b/${"x".repeat(5000)}`]) expect(browserUrl(url)).toBeNull();
});

test("only this computer and its network are private, whatever a name begins with", () => {
  for (const host of ["localhost", "app.localhost", "[::1]", "127.0.0.1", "0.0.0.0", "10.1.2.3", "192.168.1.4", "172.16.0.1", "172.31.255.1", "mac.local"]) expect([host, isPrivateHost(host)]).toEqual([host, true]);
  for (const host of ["example.com", "10.example.com", "127.0.0.1.example.com", "192.168.example.com", "172.16.0.1.nip.io", "172.32.0.1", "11.0.0.1", "local", "localhost.example.com", "[2001:db8::1]"]) expect([host, isPrivateHost(host)]).toEqual([host, false]);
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

test("why a page isn't there, in words", () => {
  expect(problemText({ kind: "load", code: "ERR_CONNECTION_REFUSED" }, "http://localhost:5173/a")).toEqual({
    title: "This page did not load", text: "Nothing answers at localhost:5173. Is its server running?", code: "ERR_CONNECTION_REFUSED",
  });
  expect(problemText({ kind: "load", code: "ERR_ODD" }, "https://shop.example/").text).toBe("shop.example can't be shown.");
  expect(problemText({ kind: "certificate", code: "ERR_CERT_AUTHORITY_INVALID" }, "https://shop.example/").title).toContain("shop.example");
});
