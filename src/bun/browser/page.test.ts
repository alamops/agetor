import { expect, test } from "bun:test";
import { LivePage } from "./page.ts";

// A page another page opened, whose address Chrome refused, against a stand-in for Chrome that never answers a new address.
const URL = "https://127.0.0.1:4430/new";

/** What Chrome answers to a method instead, once for each time it is asked. */
type Instead = Record<string, (() => unknown)[]>;

function refusedPage(instead: Instead = {}): { page: LivePage; refuse: (why: boolean, url?: string) => void; asked: () => number; sent: string[]; addresses: unknown[] } {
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
  const page = new LivePage({ send, version: "" } as never, { targetId: "t", sessionId: "s", ours: false, openerId: "o" }, { onState: nothing, onFrame: nothing, onCursor: nothing, onAsk: nothing });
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
