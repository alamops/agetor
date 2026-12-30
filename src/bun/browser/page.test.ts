import { expect, test } from "bun:test";
import { LivePage } from "./page.ts";
import { PAGE_BINDING } from "./page-script.ts";

// A page another page opened, whose address Chrome refused, against a stand-in for Chrome that never answers a new address.
const URL = "https://127.0.0.1:4430/new";

/** What Chrome answers to a method instead, once for each time it is asked. */
type Instead = Record<string, (() => unknown)[]>;

function refusedPage(instead: Instead = {}, onPicture: (width: number) => void = () => {}): { page: LivePage; refuse: (why: boolean, url?: string) => void; asked: () => number; sent: string[]; addresses: unknown[] } {
  const sent: string[] = [];
  const addresses: unknown[] = [];
  const answers: Record<string, unknown> = {
    "Page.getFrameTree": { frameTree: { frame: { id: "main", url: "chrome-error://chromewebdata/", unreachableUrl: URL } } },
    "Page.getNavigationHistory": { currentIndex: 0, entries: [{ id: 1, url: URL, title: "Privacy error" }] },
  };
  const send = async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
    sent.push(method);
    if (method === "Page.navigate") addresses.push(params?.url);
    const other = instead[method]?.shift();
    if (other) return other() as T;
    return method === "Page.navigate" ? new Promise<T>(() => {}) : Promise.resolve((answers[method] ?? {}) as T);
  };
  const nothing = () => {};
  const page = new LivePage({ send, version: "" } as never, { targetId: "t", sessionId: "s", ours: false, openerId: "o" }, { onState: nothing, onFrame: (_, width) => onPicture(width), onCursor: nothing, onAsk: nothing });
  return {
    page,
    sent,
    addresses,
    refuse: (why, url = URL) => {
      if (why) page.handle({ method: "Network.loadingFailed", params: { requestId: "l", type: "Document", errorText: "net::ERR_CERT_AUTHORITY_INVALID" }, sessionId: "s" });
      page.handle({ method: "Page.frameNavigated", params: { frame: { id: "main", url: "chrome-error://chromewebdata/", unreachableUrl: url, loaderId: "l" } }, sessionId: "s" });
    },
    asked: () => sent.filter((m) => m === "Page.navigate").length,
  };
}

test("a refused page that said why is not asked for again, so nothing gets in the way of trusting it", async () => {
  const { page, refuse, asked } = refusedPage();
  refuse(true);
  await page.begin();
  expect(asked()).toBe(0);
  expect(page.state.problem).toEqual({ kind: "certificate", code: "ERR_CERT_AUTHORITY_INVALID" });
  void page.trustCertificate();
  await Bun.sleep(0);
  expect(asked()).toBe(1);
});

test("one that is trusted before it has begun is asked for once", async () => {
  const { page, refuse, asked } = refusedPage();
  refuse(true);
  void page.trustCertificate();
  await Bun.sleep(0);
  await page.begin();
  expect(asked()).toBe(1);
});

test("one that didn't say why is asked again", async () => {
  const { page, refuse, asked } = refusedPage();
  refuse(false);
  void page.begin();
  await Bun.sleep(0);
  expect(asked()).toBe(1);
});

const inactive = () => {
  throw new Error("Security.enable: Not attached to an active page");
};

test("a yes that Chrome doesn't take yet is given again", async () => {
  const { page, refuse, addresses } = refusedPage({ "Security.enable": [inactive, inactive] });
  refuse(true);
  void page.trustCertificate();
  await Bun.sleep(200);
  expect(addresses).toEqual([URL]);
});

test("a yes given while the address still sends Chrome on counts for the one it was refused at", async () => {
  const there = "https://login.test/in";
  const { page, refuse, addresses } = refusedPage({ "Security.enable": [() => (refuse(true, there), inactive())] });
  refuse(true);
  void page.trustCertificate();
  await Bun.sleep(100);
  expect(addresses).toEqual([there]);
});

test("a yes for an address the user has left meanwhile opens nothing", async () => {
  const { page, refuse, addresses } = refusedPage({ "Security.enable": [() => (void page.go("https://else.test/"), inactive())] });
  refuse(true);
  await page.trustCertificate();
  expect(addresses).toEqual(["https://else.test/"]);
});

/** At the second of two entries, where going back to the first is refused. Chrome says for `late` more answers that it is on its way there. */
async function refusedOnTheWayBack(late: number) {
  const entries = [{ id: 1, url: "https://a.test/", title: "A" }, { id: 2, url: "https://b.test/", title: "B" }];
  const at = (currentIndex: number) => () => ({ currentIndex, entries });
  const history: (() => unknown)[] = [];
  const got = refusedPage({ "Page.getNavigationHistory": history, "Page.getFrameTree": Array(9).fill(() => ({ frameTree: { frame: { id: "main", url: "https://b.test/" } } })) });
  const { page, refuse } = got;
  const say = (method: string, params: Record<string, unknown>) => page.handle({ method, params, sessionId: "s" });
  refuse(true);
  await page.trustCertificate.call(Object.assign(page, { go: async () => {} }));
  delete (page as Partial<LivePage>).go;
  history.length = 0;
  history.push(at(1), at(1));
  say("Page.frameNavigated", { frame: { id: "main", url: "https://b.test/", loaderId: "b" } });
  await page.move("back");
  say("Network.requestWillBeSent", { requestId: "a", type: "Document", frameId: "main", request: { method: "GET", url: "https://a.test/" } });
  history.push(...Array(late + 1).fill(at(0)), ...Array(9).fill(at(1)));
  say("Security.certificateError", { eventId: 1, errorType: "ERR_CERT_AUTHORITY_INVALID", requestURL: "https://a.test/" });
  await Bun.sleep(0);
  got.sent.length = 0;
  return got;
}

test("forward right after a refusal shows the page that is still there", async () => {
  const { page, sent } = await refusedOnTheWayBack(3);
  expect(page.state).toMatchObject({ url: "https://a.test/", problem: { kind: "certificate" } });
  await page.move("forward");
  expect(page.state).toMatchObject({ url: "https://b.test/", problem: null });
  expect(sent).not.toContain("Page.navigateToHistoryEntry");
});

test("a new address while a move waits wins", async () => {
  const { page, sent, addresses } = await refusedOnTheWayBack(3);
  const moved = page.move("forward");
  void page.go("https://else.test/");
  await moved;
  // Chrome would drop it too, as long as it hasn't dropped the refused one.
  expect(addresses).toEqual([]);
  page.handle({ method: "Network.loadingFailed", params: { requestId: "a", type: "Document", errorText: "net::ERR_ABORTED", canceled: true }, sessionId: "s" });
  await Bun.sleep(0);
  expect(addresses).toEqual(["https://else.test/"]);
  expect(sent).not.toContain("Page.navigateToHistoryEntry");
});

test("a way back inside one document is not taken for the next address", async () => {
  const entries = [{ id: 1, url: "https://b.test/", title: "B" }, { id: 2, url: "https://b.test/#more", title: "B" }];
  const history: (() => unknown)[] = [];
  const { page, refuse, sent } = refusedPage({ "Page.getNavigationHistory": history });
  const say = (method: string, params: Record<string, unknown>) => page.handle({ method, params, sessionId: "s" });
  refuse(true);
  void page.trustCertificate();
  await Bun.sleep(0);
  history.length = 0;
  history.push(() => ({ currentIndex: 1, entries }), () => ({ currentIndex: 1, entries }), ...Array(9).fill(() => ({ currentIndex: 0, entries })));
  say("Page.frameNavigated", { frame: { id: "main", url: "https://b.test/#more", loaderId: "b" } });
  await page.move("back");
  say("Page.navigatedWithinDocument", { frameId: "main", url: "https://b.test/" });
  say("Network.requestWillBeSent", { requestId: "a", type: "Document", frameId: "main", request: { method: "GET", url: "https://a.test/" } });
  say("Security.certificateError", { eventId: 1, errorType: "ERR_CERT_AUTHORITY_INVALID", requestURL: "https://a.test/" });
  sent.length = 0;
  const began = Date.now();
  await page.move("back");
  // What was there still is, and nothing is waited for.
  expect(sent).not.toContain("Page.navigateToHistoryEntry");
  expect(Date.now() - began).toBeLessThan(1000);
});

test("a title the page gave itself stays when Chrome's list still has the one before", async () => {
  const history: (() => unknown)[] = [];
  const { page } = refusedPage({ "Page.getNavigationHistory": history });
  const say = (method: string, params: Record<string, unknown>) => page.handle({ method, params, sessionId: "s" });
  history.push(...Array(3).fill(() => ({ currentIndex: 0, entries: [{ id: 1, url: URL, title: "Before" }] })));
  say("Page.frameNavigated", { frame: { id: "main", url: URL, loaderId: "a" } });
  await Bun.sleep(0);
  expect(page.state.title).toBe("Before");
  say("Runtime.bindingCalled", { name: PAGE_BINDING, payload: JSON.stringify({ is: "title", title: "After" }), executionContextId: 1 });
  say("Page.frameStoppedLoading", { frameId: "main" });
  await Bun.sleep(0);
  expect(page.state.title).toBe("After");
  // Another document has its own.
  say("Page.frameNavigated", { frame: { id: "main", url: URL, loaderId: "b" } });
  await Bun.sleep(0);
  expect(page.state.title).toBe("Before");
});

test("what a page asks for at an address that was refused before says nothing about the page", async () => {
  const { page, addresses } = await refusedOnTheWayBack(0);
  const say = (method: string, params: Record<string, unknown>) => page.handle({ method, params, sessionId: "s" });
  say("Network.loadingFailed", { requestId: "a", type: "Document", errorText: "net::ERR_ABORTED", canceled: true });
  await page.move("forward");
  say("Security.certificateError", { eventId: 2, errorType: "ERR_CERT_AUTHORITY_INVALID", requestURL: "https://a.test/" });
  expect(page.state.problem).toBeNull();
  void page.go("https://else.test/");
  await Bun.sleep(0);
  expect(addresses).toEqual(["https://else.test/"]);
});

/** At the second of two entries, on the way back to the first, whose certificate will be refused. */
async function onTheWayBack() {
  const entries = [{ id: 1, url: "https://a.test/", title: "A" }, { id: 2, url: "https://b.test/", title: "B" }, { id: 3, url: "https://c.test/", title: "C" }];
  const { page, refuse } = refusedPage({ "Page.getNavigationHistory": Array(40).fill(() => ({ currentIndex: 1, entries })) });
  const say = (method: string, params: Record<string, unknown>) => page.handle({ method, params, sessionId: "s" });
  refuse(true);
  void page.trustCertificate();
  await Bun.sleep(0);
  say("Page.frameNavigated", { frame: { id: "main", url: "https://b.test/", loaderId: "b" } });
  await page.move("back");
  const refusedAt = async (url: string) => {
    say("Network.requestWillBeSent", { requestId: "a", type: "Document", frameId: "main", request: { method: "GET", url } });
    say("Security.certificateError", { eventId: 1, errorType: "ERR_CERT_AUTHORITY_INVALID", requestURL: url });
    await Bun.sleep(0);
  };
  return { page, say, refusedAt };
}

test("a page that writes down where it was as it is left doesn't lose the way back", async () => {
  const { page, say, refusedAt } = await onTheWayBack();
  say("Page.navigatedWithinDocument", { frameId: "main", url: "https://b.test/" });
  await refusedAt("https://a.test/");
  expect(page.state).toMatchObject({ canGoBack: false, canGoForward: true });
});

test("a move the user took back is not taken for the next address", async () => {
  const { page, refusedAt } = await onTheWayBack();
  await refusedAt("https://d.test/");
  expect(page.state.canGoBack).toBe(true);
});

test("one that leaves the screen while it gets its size is not filmed, and is when it comes back", async () => {
  const sized: (() => void)[] = [];
  const slowly = () => new Promise<void>((resolve) => sized.push(resolve));
  const { page, sent } = refusedPage({ "Emulation.setDeviceMetricsOverride": [slowly, slowly] });
  const view = { width: 500, height: 400, scale: 1 };
  void page.show(view);
  void page.show(null);
  sized.shift()!();
  await Bun.sleep(0);
  expect(sent).toEqual(["Emulation.setDeviceMetricsOverride"]);
  await page.show(view);
  await page.show(null);
  expect(sent.splice(0)).toEqual(["Emulation.setDeviceMetricsOverride", "Page.startScreencast", "Page.stopScreencast"]);

  // Back before the size is there: begun once, and not before.
  void page.show({ ...view, width: 600 });
  void page.show(null);
  void page.show({ ...view, width: 600 });
  await Bun.sleep(0);
  expect(sent).toEqual(["Emulation.setDeviceMetricsOverride"]);
  sized.shift()!();
  await Bun.sleep(0);
  expect(sent).toEqual(["Emulation.setDeviceMetricsOverride", "Page.startScreencast"]);
});

test("one whose first picture does not come is asked again, until it does or nobody looks", async () => {
  const { page, sent } = refusedPage();
  const view = { width: 500, height: 400, scale: 1 };
  const began = () => sent.filter((m) => m === "Page.startScreencast").length;
  const picture = () => page.handle({ method: "Page.screencastFrame", params: { data: "", metadata: { deviceWidth: 500, deviceHeight: 400 }, sessionId: 1 }, sessionId: "s" });
  await page.show(view);
  await Bun.sleep(600);
  expect(sent).toEqual(["Emulation.setDeviceMetricsOverride", "Page.startScreencast", "Page.stopScreencast", "Page.startScreencast"]);
  picture();
  await Bun.sleep(1100);
  expect(began()).toBe(2);
  await page.show(null);
  await page.show(view);
  picture();
  await page.show(null);
  await page.show(view);
  await page.show(null);
  await Bun.sleep(600);
  expect(began()).toBe(4);
});

test("one that is refused while it goes to another address is asked again", async () => {
  const refuse = () => {
    throw new Error("Page.startScreencast: Not attached to an active page");
  };
  const { page, sent } = refusedPage({ "Page.startScreencast": [() => ({}), refuse] });
  await page.show({ width: 500, height: 400, scale: 1 });
  await Bun.sleep(1700);
  expect(sent.filter((m) => m === "Page.startScreencast").length).toBe(3);
  await page.show(null);
});

test("one that asks something is shown without its new size, which it gets once that is answered", async () => {
  const never = () => new Promise(() => {});
  const { page, sent } = refusedPage({ "Emulation.setDeviceMetricsOverride": [never, never] });
  const asks = () => page.handle({ method: "Page.javascriptDialogOpening", params: { type: "alert", message: "Hi", url: URL, defaultPrompt: "" }, sessionId: "s" });
  // Also when it begins to ask while it is waited for.
  const shown = page.show({ width: 500, height: 400, scale: 1 });
  await Bun.sleep(0);
  asks();
  await shown;
  expect(sent.splice(0)).toEqual(["Emulation.setDeviceMetricsOverride", "Page.startScreencast"]);
  await page.show(null);
  await page.show({ width: 600, height: 400, scale: 1 });
  expect(sent.splice(0)).toEqual(["Page.stopScreencast", "Emulation.setDeviceMetricsOverride", "Page.startScreencast"]);
  await page.show(null);
});

test("one that lost its size gets it back, and is not shown until then", async () => {
  const pictures: number[] = [];
  const { page, sent } = refusedPage({}, (width) => pictures.push(width));
  const picture = (deviceWidth: number, deviceHeight: number) => page.handle({ method: "Page.screencastFrame", params: { data: "", metadata: { deviceWidth, deviceHeight }, sessionId: 1 }, sessionId: "s" });
  const sizes = () => sent.filter((m) => m === "Emulation.setDeviceMetricsOverride").length;
  await page.show({ width: 559, height: 603, scale: 1 });
  picture(500, 169);
  picture(500, 169);
  expect(sizes()).toBe(2);
  await Bun.sleep(0);
  picture(559, 603);
  expect(pictures).toEqual([559]);
  expect(sizes()).toBe(2);
  // Not for ever, when it does not help.
  for (let i = 0; i < 10; i++) {
    picture(500, 169);
    await Bun.sleep(0);
  }
  expect(sizes()).toBe(7);
  await page.show(null);
});
