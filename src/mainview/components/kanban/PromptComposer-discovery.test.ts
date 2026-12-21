// Agent discovery for a multi-repository composer (finding M7, issue #291):
// one `GET /agent-discovery` per repository must wait for the task's event
// stream and stay bounded, so opening a 16-repository task can't starve the
// stream in the webview's per-host connection budget. Drives
// `discoverAgentCapabilities` — the request half of `useAgentCapabilities` —
// with `api.listAgentCapabilities` spied (no React harness, house convention).
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createElement } from "react";
import { api } from "@/lib/api";
import { __forTest } from "@/lib/claude-ext-store";
import { MULTI_SCOPE_CONCURRENCY } from "@/lib/use-project-files";
import { mount, until } from "../claude-ext/servers-test-host";
import { discoverAgentCapabilities, useAgentCapabilities } from "./PromptComposer";

type Caps = Awaited<ReturnType<typeof api.listAgentCapabilities>>;

let spies: Array<{ mockRestore: () => void }> = [];
afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore();
});

function manualStub() {
  const pending: Array<{ workdir: string; resolve: (c: Caps) => void }> = [];
  let inFlight = 0;
  let peak = 0;
  const spy = spyOn(api, "listAgentCapabilities").mockImplementation(((opts: { workdir?: string | null }) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    return new Promise<Caps>((resolve) => {
      pending.push({ workdir: opts.workdir ?? "", resolve: (c) => { inFlight -= 1; resolve(c); } });
    });
  }) as typeof api.listAgentCapabilities);
  spies.push(spy);
  return { spy, pending, get inFlight() { return inFlight; }, get peak() { return peak; } };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const caps = (name: string): Caps => ({ commands: [{ name } as Caps["commands"][number]], extensions: [] });
const dirs = (n: number) => Array.from({ length: n }, (_, i) => ({ dir: `/t/disc-${i}` }));

describe("discoverAgentCapabilities", () => {
  test("a multi-repository discovery waits on awaitReady, then keeps at most the cap in flight", async () => {
    const stub = manualStub();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const run = discoverAgentCapabilities("claude-code", dirs(5), { awaitReady: () => gate });
    await flush();
    expect(stub.spy).toHaveBeenCalledTimes(0);
    open();
    await flush();
    expect(stub.inFlight).toBe(MULTI_SCOPE_CONCURRENCY);
    while (stub.pending.length > 0) {
      expect(stub.inFlight).toBeLessThanOrEqual(MULTI_SCOPE_CONCURRENCY);
      const next = stub.pending.shift()!;
      next.resolve(caps(next.workdir));
      await flush();
    }
    const merged = await run;
    expect(stub.peak).toBe(MULTI_SCOPE_CONCURRENCY);
    // Scope order is preserved through the bounded fan-out.
    expect(merged?.commands.map((c) => c.name)).toEqual(dirs(5).map((d) => d.dir));
  });

  test("a discovery superseded while waiting on the gate sends nothing", async () => {
    const stub = manualStub();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    let current = true;
    const run = discoverAgentCapabilities("claude-code", dirs(3), { awaitReady: () => gate, isCurrent: () => current });
    current = false;
    open();
    expect(await run).toBeNull();
    expect(stub.spy).toHaveBeenCalledTimes(0);
  });

  test("a single scope fetches at once and never waits on the gate", async () => {
    const stub = manualStub();
    const never = new Promise<void>(() => {});
    const run = discoverAgentCapabilities("claude-code", dirs(1), { awaitReady: () => never });
    await flush();
    expect(stub.spy).toHaveBeenCalledTimes(1);
    stub.pending.shift()!.resolve(caps("only"));
    expect((await run)?.commands.map((c) => c.name)).toEqual(["only"]);
  });

  test("a failed repository contributes nothing; the others still merge", async () => {
    const spy = spyOn(api, "listAgentCapabilities").mockImplementation((async (opts: { workdir?: string | null }) => {
      if (opts.workdir === "/t/disc-0") throw new Error("down");
      return caps(opts.workdir ?? "");
    }) as typeof api.listAgentCapabilities);
    spies.push(spy);
    const merged = await discoverAgentCapabilities("claude-code", dirs(3));
    expect(merged?.commands.map((c) => c.name)).toEqual(["/t/disc-1", "/t/disc-2"]);
  });
});

describe("the task of a Claude session with several repositories", () => {
  test("goes with every request of the discovery, and with none when it is not given", async () => {
    const spy = spyOn(api, "listAgentCapabilities").mockImplementation((async () => caps("x")) as typeof api.listAgentCapabilities);
    spies.push(spy);
    await discoverAgentCapabilities("claude-code", dirs(3), { task: "t-multi" });
    expect(spy.mock.calls.map(([o]) => o.task)).toEqual(["t-multi", "t-multi", "t-multi"]);
    spy.mockClear();
    await discoverAgentCapabilities("claude-code", dirs(2), { task: null });
    await discoverAgentCapabilities("claude-code", dirs(1));
    expect(spy.mock.calls.length).toBe(3);
    for (const [o] of spy.mock.calls) expect(o).not.toHaveProperty("task");
  });

  test("useAgentCapabilities sends it, and reads again when it changes for the same folders", async () => {
    const spy = spyOn(api, "listAgentCapabilities").mockImplementation((async () => caps("x")) as typeof api.listAgentCapabilities);
    spies.push(spy);
    __forTest.reset();
    const Probe = ({ task }: { task: string | null }) => {
      useAgentCapabilities("claude-code", dirs(2), { task });
      return null;
    };
    const screen = await mount(createElement(Probe, { task: null }));
    try {
      await until("the first read", () => spy.mock.calls.length === 2);
      expect(spy.mock.calls.map(([o]) => o.task ?? null)).toEqual([null, null]);
      await screen.render(createElement(Probe, { task: "t-multi" }));
      await until("the read with the task", () => spy.mock.calls.length === 4);
      expect(spy.mock.calls.slice(2).map(([o]) => o.task)).toEqual(["t-multi", "t-multi"]);
    } finally {
      await screen.unmount();
      __forTest.reset();
    }
  });
});

describe("a launch with several repositories, before there is a task", () => {
  test("every request of the discovery says so, with one repository left too; a launch with one project does not", async () => {
    const spy = spyOn(api, "listAgentCapabilities").mockImplementation((async () => caps("x")) as typeof api.listAgentCapabilities);
    spies.push(spy);
    await discoverAgentCapabilities("claude-code", dirs(2), { multiRepo: true });
    await discoverAgentCapabilities("claude-code", dirs(1), { multiRepo: true });
    expect(spy.mock.calls.map(([o]) => o.multiRepo)).toEqual([true, true, true]);
    spy.mockClear();
    await discoverAgentCapabilities("claude-code", dirs(1), { multiRepo: false });
    await discoverAgentCapabilities("claude-code", dirs(1));
    for (const [o] of spy.mock.calls) expect(o).not.toHaveProperty("multiRepo");
  });

  test("the request carries it as `multiRepo=1`, beside the folder and the ref", async () => {
    const real = globalThis.fetch;
    const asked: string[] = [];
    globalThis.fetch = (async (input: string) => {
      asked.push(new URL(String(input)).search);
      return new Response('{"commands":[],"extensions":[]}', { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    try {
      await api.listAgentCapabilities({ agent: "claude-code", workdir: "/t/one", branch: "main", multiRepo: true });
      await api.listAgentCapabilities({ agent: "claude-code", workdir: "/t/one", multiRepo: false });
    } finally {
      globalThis.fetch = real;
    }
    expect(asked).toEqual(["?agent=claude-code&workdir=%2Ft%2Fone&branch=main&multiRepo=1", "?agent=claude-code&workdir=%2Ft%2Fone"]);
  });

  test("changing between one project and several reads again, and never shows the other one's lists", async () => {
    const stub = manualStub();
    __forTest.reset();
    const seen: string[] = [];
    const Probe = ({ multiRepo }: { multiRepo: boolean }) => {
      const { commands } = useAgentCapabilities("claude-code", { dir: "/t/one" }, { multiRepo });
      seen.push(`${multiRepo ? "several" : "one"}: ${commands.map((c) => c.name).join()}`);
      return null;
    };
    const land = async (name: string): Promise<void> => {
      await until("the read", () => stub.pending.length > 0);
      stub.pending.shift()!.resolve(caps(name));
    };
    const screen = await mount(createElement(Probe, { multiRepo: false }));
    try {
      await land("/of-one");
      await until("its lists", () => seen.at(-1) === "one: /of-one");
      await screen.render(createElement(Probe, { multiRepo: true }));
      await land("/of-several");
      await until("the others", () => seen.at(-1) === "several: /of-several");
      await screen.render(createElement(Probe, { multiRepo: false }));
      await land("/of-one");
      await until("back", () => seen.at(-1) === "one: /of-one");
      expect(stub.spy).toHaveBeenCalledTimes(3);
      expect([...new Set(seen)].sort()).toEqual(["one: ", "one: /of-one", "several: ", "several: /of-several"]);
    } finally {
      await screen.unmount();
      __forTest.reset();
    }
  });
});

describe("a read that is given up", () => {
  test("is ended: its request has the signal, and gives its connection back", async () => {
    const real = globalThis.fetch;
    let ended = false;
    globalThis.fetch = ((_: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        ended = true;
        reject(new DOMException("aborted", "AbortError"));
      });
    })) as unknown as typeof fetch;
    try {
      const late = new AbortController();
      const read = discoverAgentCapabilities("claude-code", dirs(1), { signal: late.signal });
      await flush();
      late.abort();
      await flush();
      expect(ended).toBe(true);
      expect(await read).toBeNull();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe("a refresh of lists that are shown", () => {
  test("a discovery that could read nothing says so", async () => {
    const spy = spyOn(api, "listAgentCapabilities").mockImplementation((async () => { throw new Error("offline"); }) as typeof api.listAgentCapabilities);
    spies.push(spy);
    expect(await discoverAgentCapabilities("claude-code", dirs(2))).toBeNull();
    expect(await discoverAgentCapabilities("claude-code", dirs(1))).toBeNull();
  });

  test("useAgentCapabilities reads again when the Claude extensions changed, once for several changes", async () => {
    let name = "before";
    const spy = spyOn(api, "listAgentCapabilities").mockImplementation((async () => caps(name)) as typeof api.listAgentCapabilities);
    spies.push(spy);
    __forTest.reset();
    const seen: string[][] = [];
    const Probe = () => {
      seen.push(useAgentCapabilities("claude-code", { dir: "/t/repo" }).commands.map((c) => c.name));
      return null;
    };
    const screen = await mount(createElement(Probe));
    try {
      await until("the first lists", () => seen.at(-1)?.[0] === "before");
      expect(spy).toHaveBeenCalledTimes(1);
      name = "after";
      const before = seen.length;
      __forTest.seed({ version: 1 });
      __forTest.seed({ version: 2 });
      await until("the new lists", () => seen.at(-1)?.[0] === "after");
      expect(spy).toHaveBeenCalledTimes(2);
      // The old ones stayed until then.
      expect(seen.slice(before).some((list) => list.length === 0)).toBe(false);
    } finally {
      await screen.unmount();
      __forTest.reset();
    }
  });

  test("a failed read keeps the lists of the same scope, and never those of the scope before", async () => {
    let answer: () => Promise<Caps> = async () => caps("first");
    const spy = spyOn(api, "listAgentCapabilities").mockImplementation((() => answer()) as typeof api.listAgentCapabilities);
    spies.push(spy);
    __forTest.reset();
    let shown: string[] = [];
    const Probe = ({ dir }: { dir: string }) => {
      shown = useAgentCapabilities("claude-code", { dir }).commands.map((c) => c.name);
      return null;
    };
    const screen = await mount(createElement(Probe, { dir: "/t/one" }));
    try {
      await until("the first lists", () => shown[0] === "first");
      answer = async () => { throw new Error("offline"); };
      __forTest.seed({ version: 1 });
      await until("the failed refresh", () => spy.mock.calls.length === 2);
      // A render lets what the failure would have changed show up first.
      await screen.render(createElement(Probe, { dir: "/t/one" }));
      expect(shown).toEqual(["first"]);

      // The other scope's first read is still under way when a change comes: what follows is no refresh of lists it has.
      answer = () => new Promise<Caps>(() => {});
      await screen.render(createElement(Probe, { dir: "/t/two" }));
      await until("its first read", () => spy.mock.calls.length === 3);
      answer = async () => { throw new Error("offline"); };
      __forTest.seed({ version: 2 });
      await until("the lists of the scope before are gone", () => spy.mock.calls.length === 4 && shown.length === 0);
    } finally {
      await screen.unmount();
      __forTest.reset();
    }
  });
});
