import { expect, test } from "bun:test";
import { LivePage } from "./page.ts";

// A page another page opened, whose address Chrome refused, against a stand-in for Chrome that never answers a new address.
const URL = "https://127.0.0.1:4430/new";

function refusedPage(): { page: LivePage; refuse: (why: boolean) => void; asked: () => number } {
  const sent: string[] = [];
  const answers: Record<string, unknown> = {
    "Page.getFrameTree": { frameTree: { frame: { id: "main", url: "chrome-error://chromewebdata/", unreachableUrl: URL } } },
    "Page.getNavigationHistory": { currentIndex: 0, entries: [{ id: 1, url: URL, title: "Privacy error" }] },
  };
  const send = <T,>(method: string): Promise<T> => {
    sent.push(method);
    return method === "Page.navigate" ? new Promise<T>(() => {}) : Promise.resolve((answers[method] ?? {}) as T);
  };
  const nothing = () => {};
  const page = new LivePage({ send, version: "" } as never, { targetId: "t", sessionId: "s", ours: false, openerId: "o" }, { onState: nothing, onFrame: nothing, onCursor: nothing, onAsk: nothing });
  return {
    page,
    refuse: (why) => {
      if (why) page.handle({ method: "Network.loadingFailed", params: { requestId: "l", type: "Document", errorText: "net::ERR_CERT_AUTHORITY_INVALID" }, sessionId: "s" });
      page.handle({ method: "Page.frameNavigated", params: { frame: { id: "main", url: "chrome-error://chromewebdata/", unreachableUrl: URL, loaderId: "l" } }, sessionId: "s" });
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
