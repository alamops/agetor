// The module store behind the dictation UI (docs/plans/agetor-whisper.md §3.11,
// §4 T6): status loading and refresh, download overlays, settings patches,
// model events, notices and the setup request. The API client is a fake.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { DictationModelId, DictationSettings, DictationStatus } from "../../../shared/dictation.ts";
import {
  __resetDictationStoreForTests,
  __setDictationApiForTests,
  applyDictationModelEvent,
  cancelModelDownload,
  clearDictationSetupRequest,
  dismissNotice,
  ensureStatus,
  getDictationLevel,
  getDictationSnapshot,
  isDictationEnabled,
  isDictationSessionElement,
  onNoticeDismissed,
  pushNotice,
  refreshStatus,
  removeModel,
  requestDictationSetup,
  resetRecordingState,
  setLevel,
  setRecordingState,
  shallowEqual,
  startModelDownload,
  subscribeDictation,
  subscribeDictationLevel,
  updateDictationSettings,
  type DictationApi,
  type DictationModelEvent,
} from "./store.ts";

type ModelState = DictationStatus["models"][number]["state"];

function status(turbo: ModelState = "ready", small: ModelState = "absent", settings: Partial<DictationSettings> = {}): DictationStatus {
  return {
    helper: "ok",
    settings: { enabled: true, model: "turbo", language: "auto", words: [], ...settings },
    models: [
      { id: "turbo", state: turbo, receivedBytes: turbo === "ready" ? 574041195 : 0 },
      { id: "small", state: small, receivedBytes: small === "ready" ? 190085487 : 0 },
    ],
  };
}

interface Harness {
  /** What the fake server answers `getDictation` with; an Error means the call fails. */
  server: { current: DictationStatus | Error };
  calls: Array<{ name: string; args: unknown[] }>;
  /** When set, `getDictation` waits for it. */
  gate: { current: Promise<void> | null };
}

let h: Harness;

function names(name: string): unknown[][] {
  return h.calls.filter((c) => c.name === name).map((c) => c.args);
}

beforeEach(() => {
  __resetDictationStoreForTests();
  h = { server: { current: status() }, calls: [], gate: { current: null } };
  const rec =
    <A extends unknown[], R>(name: string, fn: (...a: A) => R) =>
    (...args: A): R => {
      h.calls.push({ name, args });
      return fn(...args);
    };
  const api = {
    getDictation: rec("getDictation", async () => {
      if (h.gate.current) await h.gate.current;
      const s = h.server.current;
      if (s instanceof Error) throw s;
      return JSON.parse(JSON.stringify(s)) as DictationStatus;
    }),
    putDictationSettings: rec("putDictationSettings", async (patch: Partial<DictationSettings>) => {
      const s = h.server.current;
      if (s instanceof Error) throw s;
      const next = { ...s, settings: { ...s.settings, ...patch } };
      h.server.current = next;
      return next;
    }),
    startDictationModelDownload: rec("startDictationModelDownload", async (_id: DictationModelId) => undefined),
    cancelDictationModelDownload: rec("cancelDictationModelDownload", async (_id: DictationModelId) => undefined),
    removeDictationModel: rec("removeDictationModel", async (_id: DictationModelId) => undefined),
  };
  __setDictationApiForTests(api as unknown as DictationApi);
});

afterEach(() => {
  __setDictationApiForTests(null);
  __resetDictationStoreForTests();
});

const ev = (modelId: DictationModelId, phase: DictationModelEvent["phase"], over: Partial<DictationModelEvent> = {}): DictationModelEvent => ({
  type: "dictation_model",
  modelId,
  phase,
  receivedBytes: 100,
  totalBytes: 1000,
  ...over,
});

const row = (id: DictationModelId) => getDictationSnapshot().status!.models.find((m) => m.id === id)!;

describe("the snapshot", () => {
  test("starts with the mic enabled and nothing loaded (D12)", () => {
    const s = getDictationSnapshot();
    expect(s.status).toBeNull();
    expect(s.enabled).toBe(true);
    expect(isDictationEnabled()).toBe(true);
    expect(s.recording.phase).toBe("idle");
    expect(s.notices).toEqual([]);
    expect(s.downloads).toEqual({});
    expect(s.setupRequested).toBe(false);
  });

  test("is the same object between changes and a new one after each", () => {
    const a = getDictationSnapshot();
    expect(getDictationSnapshot()).toBe(a);
    requestDictationSetup();
    expect(getDictationSnapshot()).not.toBe(a);
  });

  test("a recording-state write that changes nothing notifies nobody", () => {
    let hits = 0;
    const off = subscribeDictation(() => hits++);
    setRecordingState({ phase: "idle" });
    setRecordingState({ seconds: 0 });
    expect(hits).toBe(0);
    setRecordingState({ phase: "recording", seconds: 3 });
    expect(hits).toBe(1);
    setRecordingState({ seconds: 3 });
    expect(hits).toBe(1);
    off();
  });

  test("resetRecordingState goes back to idle and zeroes the level", () => {
    setRecordingState({ phase: "recording", kind: "prose", seconds: 7, via: "keys", taskId: "t" });
    setLevel(0.6);
    resetRecordingState();
    const r = getDictationSnapshot().recording;
    expect(r).toEqual({ phase: "idle", kind: null, targetEl: null, taskId: null, via: null, seconds: 0, error: null, outOfView: false });
    expect(getDictationLevel()).toBe(0);
  });

  test("a subscriber that unsubscribes hears nothing more", () => {
    let hits = 0;
    const off = subscribeDictation(() => hits++);
    requestDictationSetup();
    off();
    clearDictationSetupRequest();
    expect(hits).toBe(1);
  });

  test("shallowEqual compares plain objects by their members", () => {
    expect(shallowEqual({ a: 1, b: "x" }, { a: 1, b: "x" })).toBe(true);
    expect(shallowEqual({ a: 1 }, { a: 2 })).toBe(false);
    expect(shallowEqual({ a: 1 }, { a: 1, b: 2 } as unknown as { a: number })).toBe(false);
    expect(shallowEqual(null, null)).toBe(true);
    expect(shallowEqual(1 as unknown, 2 as unknown)).toBe(false);
    expect(shallowEqual({ a: {} }, { a: {} })).toBe(false);
  });
});

describe("the level has its own channel", () => {
  test("clamps to 0..1, skips an unchanged value and never wakes a snapshot subscriber", () => {
    let snapshotHits = 0;
    let levelHits = 0;
    const offA = subscribeDictation(() => snapshotHits++);
    const offB = subscribeDictationLevel(() => levelHits++);
    setLevel(0.5);
    setLevel(0.5);
    expect(levelHits).toBe(1);
    setLevel(7);
    expect(getDictationLevel()).toBe(1);
    setLevel(-3);
    expect(getDictationLevel()).toBe(0);
    expect(levelHits).toBe(3);
    expect(snapshotHits).toBe(0);
    offA();
    offB();
  });
});

describe("status", () => {
  test("ensureStatus loads once, single-flight, and then answers from the cache", async () => {
    const [a, b] = await Promise.all([ensureStatus(), ensureStatus()]);
    expect(a).toBe(b);
    expect(names("getDictation").length).toBe(1);
    expect(getDictationSnapshot().statusLoading).toBe(false);
    expect(await ensureStatus()).toBe(getDictationSnapshot().status);
    expect(names("getDictation").length).toBe(1);
  });

  test("refreshStatus always asks again", async () => {
    await ensureStatus();
    h.server.current = status("ready", "ready");
    await refreshStatus();
    expect(names("getDictation").length).toBe(2);
    expect(row("small").state).toBe("ready");
  });

  test("a refresh asked for while one is in flight runs again once it lands, so a change made meanwhile is not missed", async () => {
    let open!: () => void;
    h.gate.current = new Promise<void>((r) => {
      open = r;
    });
    const first = refreshStatus();
    expect(getDictationSnapshot().statusLoading).toBe(true);
    h.server.current = status("ready", "ready");
    const second = refreshStatus();
    h.gate.current = null;
    open();
    const [a, b] = await Promise.all([first, second]);
    expect(names("getDictation").length).toBe(2);
    expect(a).toBe(b);
    expect(b!.models.find((m) => m.id === "small")!.state).toBe("ready");
    expect(row("small").state).toBe("ready");
  });

  test("the enabled flag follows the settings, and a status without it hides the mic", async () => {
    h.server.current = status("ready", "absent", { enabled: false });
    await refreshStatus();
    expect(isDictationEnabled()).toBe(false);
    expect(getDictationSnapshot().enabled).toBe(false);
    h.server.current = status();
    await refreshStatus();
    expect(isDictationEnabled()).toBe(true);
  });

  test("a failed first load stays unknown: null, flagged, not loading, nothing guessed", async () => {
    h.server.current = new Error("down");
    expect(await ensureStatus()).toBeNull();
    const s = getDictationSnapshot();
    expect(s.status).toBeNull();
    expect(s.statusFailed).toBe(true);
    expect(s.statusLoading).toBe(false);
    expect(s.enabled).toBe(true);
  });

  test("a failed refresh keeps the previous status, and the next success clears the flag", async () => {
    await ensureStatus();
    const before = getDictationSnapshot().status;
    h.server.current = new Error("down");
    expect(await refreshStatus()).toBeNull();
    expect(getDictationSnapshot().status).toBe(before);
    expect(getDictationSnapshot().statusFailed).toBe(true);
    h.server.current = status("ready", "ready");
    await refreshStatus();
    expect(getDictationSnapshot().statusFailed).toBe(false);
    expect(row("small").state).toBe("ready");
  });
});

describe("a missed terminal event: stale download overlays are pruned by the next status", () => {
  test("downloading and verifying entries the server no longer reports are dropped", async () => {
    h.server.current = status("absent", "absent");
    await refreshStatus();
    applyDictationModelEvent(ev("turbo", "downloading"));
    applyDictationModelEvent(ev("small", "verifying"));
    expect(Object.keys(getDictationSnapshot().downloads).sort()).toEqual(["small", "turbo"]);
    // The terminal events never arrived: the server says turbo is absent and small is ready.
    h.server.current = status("absent", "ready");
    await refreshStatus();
    expect(getDictationSnapshot().downloads).toEqual({});
  });

  test("an entry the server still reports as downloading or verifying stays", async () => {
    h.server.current = status("downloading", "verifying");
    await refreshStatus();
    applyDictationModelEvent(ev("turbo", "downloading"));
    applyDictationModelEvent(ev("small", "verifying"));
    await refreshStatus();
    expect(Object.keys(getDictationSnapshot().downloads).sort()).toEqual(["small", "turbo"]);
  });

  test("a failed overlay stays, so its error text survives a reload", async () => {
    h.server.current = status("absent", "verifying");
    await refreshStatus();
    applyDictationModelEvent(ev("turbo", "failed", { error: "network", receivedBytes: 0 }));
    applyDictationModelEvent(ev("small", "verifying"));
    await refreshStatus();
    expect(getDictationSnapshot().downloads.turbo?.phase).toBe("failed");
    expect(getDictationSnapshot().downloads.turbo?.error).toBe("network");
    expect(getDictationSnapshot().downloads.small?.phase).toBe("verifying");
  });

  test("the pruned map is a new object only when something was dropped", async () => {
    h.server.current = status("downloading");
    await refreshStatus();
    applyDictationModelEvent(ev("turbo", "downloading"));
    const kept = getDictationSnapshot().downloads;
    await refreshStatus();
    expect(getDictationSnapshot().downloads).toBe(kept);
  });
});

describe("settings go out as a partial patch", () => {
  test("only the given fields are sent, never the cached whole settings", async () => {
    h.server.current = status("ready", "ready", { words: ["Kubernetes"], language: "pt" });
    await refreshStatus();
    await updateDictationSettings({ model: "small" });
    expect(names("putDictationSettings")).toEqual([[{ model: "small" }]]);
  });

  test("the answer replaces the cached status, and a field changed elsewhere survives a patch of another", async () => {
    h.server.current = status("ready", "ready", { words: ["a"] });
    await refreshStatus();
    // Another window changes the words behind our back.
    (h.server.current as DictationStatus).settings.words = ["a", "b"];
    const answer = await updateDictationSettings({ language: "de" });
    expect(answer.settings).toEqual({ enabled: true, model: "turbo", language: "de", words: ["a", "b"] });
    expect(getDictationSnapshot().status!.settings.words).toEqual(["a", "b"]);
    expect(getDictationSnapshot().status!.settings.language).toBe("de");
  });

  test("turning dictation off flips the enabled flag at once", async () => {
    await ensureStatus();
    await updateDictationSettings({ enabled: false });
    expect(isDictationEnabled()).toBe(false);
  });

  test("a rejected save rejects and leaves the status as it was", async () => {
    await ensureStatus();
    const before = getDictationSnapshot().status;
    h.server.current = new Error("nope");
    await expect(updateDictationSettings({ enabled: false })).rejects.toThrow("nope");
    expect(getDictationSnapshot().status).toBe(before);
    expect(isDictationEnabled()).toBe(true);
  });
});

/** Lets a status reload the store started by itself land. The tests below never call `refreshStatus`: their own call would hide a missing one. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

describe("dictation_model events", () => {
  test("downloading folds into the progress map and the status row, with no status reload", async () => {
    h.server.current = status("absent", "absent");
    await ensureStatus();
    applyDictationModelEvent(ev("turbo", "downloading", { receivedBytes: 250, totalBytes: 1000 }));
    expect(getDictationSnapshot().downloads.turbo).toEqual({ phase: "downloading", receivedBytes: 250, totalBytes: 1000 });
    expect(row("turbo")).toMatchObject({ state: "downloading", receivedBytes: 250 });
    expect(names("getDictation").length).toBe(1);
  });

  test("verifying and ready map to their own states, and ready reloads the status", async () => {
    h.server.current = status("absent", "absent");
    await ensureStatus();
    applyDictationModelEvent(ev("turbo", "verifying", { receivedBytes: 1000 }));
    expect(row("turbo").state).toBe("verifying");
    h.server.current = status("ready", "absent");
    applyDictationModelEvent(ev("turbo", "ready", { receivedBytes: 1000 }));
    expect(row("turbo").state).toBe("ready");
    await settle();
    expect(names("getDictation").length).toBe(2);
    // The server's answer, not the event's 1000 bytes.
    expect(row("turbo")).toEqual({ id: "turbo", state: "ready", receivedBytes: 574041195 });
  });

  test("a cancelled download keeps its .partial: partial with the bytes; a mismatch or nothing received is absent", async () => {
    h.server.current = status("absent", "absent");
    await ensureStatus();
    applyDictationModelEvent(ev("turbo", "cancelled", { receivedBytes: 400 }));
    expect(row("turbo")).toMatchObject({ state: "partial", receivedBytes: 400 });
    applyDictationModelEvent(ev("turbo", "failed", { receivedBytes: 400, error: "model-mismatch" }));
    expect(row("turbo")).toMatchObject({ state: "absent", receivedBytes: 0 });
    applyDictationModelEvent(ev("small", "failed", { receivedBytes: 0, error: "no-space" }));
    expect(row("small")).toMatchObject({ state: "absent", receivedBytes: 0 });
    applyDictationModelEvent(ev("small", "failed", { receivedBytes: 90, error: "network" }));
    expect(row("small")).toMatchObject({ state: "partial", receivedBytes: 90 });
  });

  test("removed is absent with no bytes, whatever the event carried", async () => {
    h.server.current = status("ready", "absent");
    await ensureStatus();
    applyDictationModelEvent(ev("turbo", "removed", { receivedBytes: 999 }));
    expect(row("turbo")).toMatchObject({ state: "absent", receivedBytes: 0 });
    expect(getDictationSnapshot().downloads.turbo?.phase).toBe("removed");
  });

  test("every terminal phase asks the server for the truth; progress phases do not", async () => {
    await ensureStatus();
    const base = names("getDictation").length;
    applyDictationModelEvent(ev("turbo", "downloading"));
    applyDictationModelEvent(ev("turbo", "verifying"));
    await settle();
    expect(names("getDictation").length).toBe(base);
    for (const [i, phase] of (["ready", "cancelled", "removed", "failed"] as const).entries()) {
      // What is on disk differs from what the event says, and changes every time: only a reload can show it.
      const onDisk = i % 2 === 0 ? "partial" : "ready";
      h.server.current = status("absent", onDisk);
      applyDictationModelEvent(ev("turbo", phase));
      await settle();
      expect(names("getDictation").length, phase).toBe(base + i + 1);
      expect(row("small").state, phase).toBe(onDisk);
    }
  });

  test("the error of a failed event is carried; an event with none carries none", async () => {
    await ensureStatus();
    applyDictationModelEvent(ev("small", "failed", { error: "no-space" }));
    expect(getDictationSnapshot().downloads.small?.error).toBe("no-space");
    applyDictationModelEvent(ev("small", "downloading"));
    expect("error" in getDictationSnapshot().downloads.small!).toBe(false);
  });

  test("an event before any status loaded still lands in the progress map", () => {
    applyDictationModelEvent(ev("turbo", "downloading"));
    expect(getDictationSnapshot().downloads.turbo?.phase).toBe("downloading");
    expect(getDictationSnapshot().status).toBeNull();
  });

  test("start, cancel and remove call their route and then reload the status", async () => {
    await ensureStatus();
    for (const [fn, route] of [
      [startModelDownload, "startDictationModelDownload"],
      [cancelModelDownload, "cancelDictationModelDownload"],
      [removeModel, "removeDictationModel"],
    ] as const) {
      h.calls.length = 0;
      await fn("small");
      await settle();
      // The route first, then one reload, and nothing else.
      expect(h.calls, route).toEqual([
        { name: route, args: ["small"] },
        { name: "getDictation", args: [] },
      ]);
    }
  });

  test("a failed start rejects, so the row can show why", async () => {
    await ensureStatus();
    const api = {
      startDictationModelDownload: async () => {
        throw new Error("no-space");
      },
      getDictation: async () => status(),
    };
    __setDictationApiForTests(api as unknown as DictationApi);
    await expect(startModelDownload("turbo")).rejects.toThrow("no-space");
  });
});

describe("the setup request", () => {
  test("is a flag the controller sets and the panel clears; setting it twice notifies once", () => {
    let hits = 0;
    const off = subscribeDictation(() => hits++);
    requestDictationSetup();
    requestDictationSetup();
    expect(getDictationSnapshot().setupRequested).toBe(true);
    expect(hits).toBe(1);
    clearDictationSetupRequest();
    clearDictationSetupRequest();
    expect(getDictationSnapshot().setupRequested).toBe(false);
    expect(hits).toBe(2);
    off();
  });
});

describe("notices", () => {
  test("ids rise from 1 and a notice without a ttl waits for dismissNotice", () => {
    const a = pushNotice({ text: "one", tone: "error" });
    const b = pushNotice({ text: "two", tone: "info" });
    expect([a, b]).toEqual([1, 2]);
    expect(getDictationSnapshot().notices.map((n) => n.text)).toEqual(["one", "two"]);
    dismissNotice(a);
    expect(getDictationSnapshot().notices.map((n) => n.text)).toEqual(["two"]);
  });

  test("a notice with a ttl removes itself", async () => {
    pushNotice({ text: "brief", tone: "info", ttlMs: 15 });
    expect(getDictationSnapshot().notices.length).toBe(1);
    await new Promise((r) => setTimeout(r, 60));
    expect(getDictationSnapshot().notices.length).toBe(0);
  });

  test("dismissing a notice cancels its timer and tells every listener once, with the notice", async () => {
    const heard: string[] = [];
    const off = onNoticeDismissed((n) => heard.push(n.text));
    const id = pushNotice({ text: "brief", tone: "info", ttlMs: 20, action: { label: "Copy", type: "copy", text: "x" } });
    dismissNotice(id);
    dismissNotice(id);
    dismissNotice(9999);
    await new Promise((r) => setTimeout(r, 50));
    expect(heard).toEqual(["brief"]);
    off();
    const id2 = pushNotice({ text: "after", tone: "error" });
    dismissNotice(id2);
    expect(heard).toEqual(["brief"]);
  });

  test("a notice keeps its action", () => {
    pushNotice({ text: "denied", tone: "error", action: { label: "Open System Settings", type: "open-mic-settings" } });
    expect(getDictationSnapshot().notices[0]!.action).toEqual({ label: "Open System Settings", type: "open-mic-settings" });
  });

  test("a store reset forgets notices, timers and the id counter", async () => {
    pushNotice({ text: "x", tone: "info", ttlMs: 10 });
    __resetDictationStoreForTests();
    expect(getDictationSnapshot().notices).toEqual([]);
    const id = pushNotice({ text: "y", tone: "info" });
    expect(id).toBe(1);
    await new Promise((r) => setTimeout(r, 40));
    expect(getDictationSnapshot().notices.map((n) => n.text)).toEqual(["y"]);
  });
});

// ---------------------------------------------------------------- bug-fix round

describe("R-S18 notices do not pile up", () => {
  const texts = (): string[] => getDictationSnapshot().notices.map((n) => n.text);
  const copyAction = (text: string) => ({ label: "Copy", type: "copy" as const, text });

  test("the same text and action again replaces the notice instead of stacking another", () => {
    const ids = [1, 2, 3, 4, 5].map(() => pushNotice({ text: "Couldn't start dictation.", tone: "error" }));
    expect(texts()).toEqual(["Couldn't start dictation."]);
    expect(getDictationSnapshot().notices[0]!.id).toBe(ids[4]!);
  });

  test("a replaced notice restarts its timer and the old one never fires", async () => {
    pushNotice({ text: "brief", tone: "info", ttlMs: 40 });
    await new Promise((r) => setTimeout(r, 25));
    const second = pushNotice({ text: "brief", tone: "info", ttlMs: 60 });
    await new Promise((r) => setTimeout(r, 30)); // past the first timer's 40 ms
    expect(getDictationSnapshot().notices.map((n) => n.id)).toEqual([second]);
    await new Promise((r) => setTimeout(r, 60));
    expect(getDictationSnapshot().notices).toEqual([]);
  });

  test("the same text with a different action, or no action, is another notice", () => {
    pushNotice({ text: "same", tone: "error" });
    pushNotice({ text: "same", tone: "error", action: { label: "Try again", type: "retry" } });
    pushNotice({ text: "same", tone: "error", action: { label: "Open System Settings", type: "open-mic-settings" } });
    expect(texts()).toEqual(["same", "same", "same"]);
  });

  test("Copy notices that carry different words are never merged, even under the same text", () => {
    pushNotice({ text: "The field was closed before the text arrived.", tone: "error", action: copyAction("first words") });
    pushNotice({ text: "The field was closed before the text arrived.", tone: "error", action: copyAction("second words") });
    expect(getDictationSnapshot().notices.map((n) => n.action?.text)).toEqual(["first words", "second words"]);
    // The very same words again are one notice.
    pushNotice({ text: "The field was closed before the text arrived.", tone: "error", action: copyAction("second words") });
    expect(getDictationSnapshot().notices.map((n) => n.action?.text)).toEqual(["first words", "second words"]);
  });

  test("a stream of different notices stays within a small cap, newest kept", () => {
    for (let i = 1; i <= 12; i++) pushNotice({ text: `notice ${i}`, tone: "error" });
    expect(texts()).toEqual(["notice 9", "notice 10", "notice 11", "notice 12"]);
  });

  test("an evicted notice is announced to the dismiss listeners like any other removal", () => {
    const heard: string[] = [];
    const off = onNoticeDismissed((n) => heard.push(n.text));
    for (let i = 1; i <= 6; i++) pushNotice({ text: `notice ${i}`, tone: "info" });
    expect(heard).toContain("notice 1");
    off();
  });

  test("a notice that carries words or audio (Copy, Try again) is never evicted to make room", () => {
    pushNotice({ text: "closed", tone: "error", action: copyAction("words one") });
    pushNotice({ text: "closed", tone: "error", action: copyAction("words two") });
    pushNotice({ text: "failed", tone: "error", action: { label: "Try again", type: "retry" } });
    for (let i = 1; i <= 10; i++) pushNotice({ text: `info ${i}`, tone: "info" });
    const kept = getDictationSnapshot().notices;
    expect(kept.filter((n) => n.action?.type === "copy").map((n) => n.action?.text)).toEqual(["words one", "words two"]);
    expect(kept.some((n) => n.action?.type === "retry")).toBe(true);
    expect(kept.length).toBeLessThanOrEqual(5);
    expect(kept.at(-1)!.text).toBe("info 10");
  });
});

describe("R-N2 the last known enabled flag is the first paint's, so mics do not flash at launch with dictation off", () => {
  const g = globalThis as unknown as Record<string, unknown>;
  let had: PropertyDescriptor | undefined;
  beforeEach(() => {
    had = Object.getOwnPropertyDescriptor(g, "localStorage");
  });
  afterEach(() => {
    if (had) Object.defineProperty(g, "localStorage", had);
    else delete g["localStorage"];
  });
  function fakeStorage(initial: Record<string, string> = {}): { map: Map<string, string>; storage: Pick<Storage, "getItem" | "setItem"> } {
    const map = new Map(Object.entries(initial));
    const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
    Object.defineProperty(g, "localStorage", { configurable: true, value: storage });
    return { map, storage };
  }
  const KEY = "agetor:dictation-enabled";

  test("a status that says off is remembered, and the next launch starts with the mics off", async () => {
    const { map } = fakeStorage();
    h.server.current = status("ready", "absent", { enabled: false });
    await refreshStatus();
    expect(map.get(KEY)).toBe("0");
    __resetDictationStoreForTests(); // the next launch
    expect(getDictationSnapshot().enabled).toBe(false);
    expect(isDictationEnabled()).toBe(false);
  });

  test("turning it back on is remembered too (the setting route's answer counts)", async () => {
    const { map } = fakeStorage({ [KEY]: "0" });
    __resetDictationStoreForTests();
    expect(isDictationEnabled()).toBe(false);
    await updateDictationSettings({ enabled: true });
    expect(isDictationEnabled()).toBe(true);
    expect(map.get(KEY)).toBe("1");
    __resetDictationStoreForTests();
    expect(isDictationEnabled()).toBe(true);
  });

  test("nothing remembered, junk, or no storage at all: enabled until the status says otherwise (D12)", () => {
    fakeStorage();
    __resetDictationStoreForTests();
    expect(isDictationEnabled()).toBe(true);
    fakeStorage({ [KEY]: "banana" });
    __resetDictationStoreForTests();
    expect(isDictationEnabled()).toBe(true);
    delete g["localStorage"];
    __resetDictationStoreForTests();
    expect(isDictationEnabled()).toBe(true);
  });

  test("a storage that throws on read or write never takes the store down", async () => {
    Object.defineProperty(g, "localStorage", {
      configurable: true,
      get: () => {
        throw new Error("SecurityError");
      },
    });
    __resetDictationStoreForTests();
    expect(isDictationEnabled()).toBe(true);
    h.server.current = status("ready", "absent", { enabled: false });
    await refreshStatus();
    expect(isDictationEnabled()).toBe(false);
    Object.defineProperty(g, "localStorage", {
      configurable: true,
      value: { getItem: () => null, setItem: () => { throw new Error("QuotaExceededError"); } },
    });
    h.server.current = status();
    await refreshStatus();
    expect(isDictationEnabled()).toBe(true);
  });

  test("a failed status load leaves the remembered value alone (a failed lookup is unknown, not on)", async () => {
    fakeStorage({ [KEY]: "0" });
    __resetDictationStoreForTests();
    h.server.current = new Error("down");
    await refreshStatus();
    expect(isDictationEnabled()).toBe(false);
  });
});

describe("the session element for the field primitives", () => {
  test("isDictationSessionElement is true for the element a non-idle session targets, and only then", () => {
    const el = {} as HTMLTextAreaElement;
    const other = {} as HTMLTextAreaElement;
    expect(isDictationSessionElement(el)).toBe(false);
    setRecordingState({ phase: "recording", kind: "prose", targetEl: el });
    expect(isDictationSessionElement(el)).toBe(true);
    expect(isDictationSessionElement(other)).toBe(false);
    expect(isDictationSessionElement(null)).toBe(false);
    resetRecordingState();
    expect(isDictationSessionElement(el)).toBe(false);
  });
});
