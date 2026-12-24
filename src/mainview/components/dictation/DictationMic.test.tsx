// The mic button, its recording pill and the field plumbing (docs/plans/agetor-whisper.md
// §4.5, §7.2). No DOM in `bun test`: markup is rendered statically for each store state,
// and the hook that registers a field is driven through a reconciler.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { render } from "ink-testing-library";
import { Text } from "ink";
// @ts-expect-error react-reconciler ships no types here (@types/react-reconciler is not installed)
import createReconciler from "react-reconciler";
// @ts-expect-error see above
import { DefaultEventPriority, NoEventPriority } from "react-reconciler/constants.js";
import { DICTATION_LIMITS, type DictationStatus } from "../../../shared/dictation.ts";
import { setCaptureFactory } from "../../lib/dictation/capture.ts";
import {
  __resetControllerForTests,
  __setControllerDepsForTests,
  getDictationPhase,
  registerTaskSink,
  startDictation,
} from "../../lib/dictation/controller.ts";
import { FakeField, dictateAndStop, setupHarness, teardownHarness } from "../../dictation-harness.ts";
import {
  __resetDictationStoreForTests,
  __setDictationApiForTests,
  refreshStatus,
  setLevel,
  setRecordingState,
  type DictationApi,
} from "../../lib/dictation/store.ts";
import {
  DictationMic,
  countdownSeconds,
  dictationPlaceholder,
  dictationSupported,
  formatClock,
  getDictationFieldOptions,
  resolveDictate,
  useDictationField,
  type DictateOptions,
  type DictationMicPlacement,
} from "./DictationMic.tsx";

import { Textarea } from "../ui/textarea.tsx";
import { Input } from "../ui/input.tsx";
import { SearchInput } from "../ui/search-input.tsx";

const h = renderToStaticMarkup;
const nav = globalThis.navigator as unknown as Record<string, unknown>;

let platformDescriptor: PropertyDescriptor | undefined;
let mediaDescriptor: PropertyDescriptor | undefined;

function setPlatform(value: string): void {
  Object.defineProperty(nav, "platform", { value, configurable: true });
}
function setGetUserMedia(on: boolean): void {
  Object.defineProperty(nav, "mediaDevices", {
    value: on ? { getUserMedia: async () => ({}) } : undefined,
    configurable: true,
  });
}

beforeEach(() => {
  platformDescriptor = Object.getOwnPropertyDescriptor(nav, "platform");
  mediaDescriptor = Object.getOwnPropertyDescriptor(nav, "mediaDevices");
  __resetDictationStoreForTests();
  setPlatform("MacIntel");
  setGetUserMedia(true);
});
afterEach(() => {
  __resetDictationStoreForTests();
  if (platformDescriptor) Object.defineProperty(nav, "platform", platformDescriptor);
  else delete nav["platform"];
  if (mediaDescriptor) Object.defineProperty(nav, "mediaDevices", mediaDescriptor);
  else delete nav["mediaDevices"];
});

describe("the timer helpers", () => {
  test("formatClock is m:ss, never negative, whole seconds", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(5)).toBe("0:05");
    expect(formatClock(59.9)).toBe("0:59");
    expect(formatClock(60)).toBe("1:00");
    expect(formatClock(75)).toBe("1:15");
    expect(formatClock(599)).toBe("9:59");
    expect(formatClock(600)).toBe("10:00");
    expect(formatClock(-4)).toBe("0:00");
  });

  test("the countdown starts with the last minute of the limit and bottoms out at zero", () => {
    expect(countdownSeconds(0)).toBeNull();
    expect(countdownSeconds(539)).toBeNull();
    expect(countdownSeconds(DICTATION_LIMITS.maxSeconds - 60)).toBe(60);
    expect(countdownSeconds(541)).toBe(59);
    expect(countdownSeconds(599)).toBe(1);
    expect(countdownSeconds(600)).toBe(0);
    expect(countdownSeconds(650)).toBe(0);
  });

  test("resolveDictate turns a kind into options, passes options through, and null or undefined mean no mic", () => {
    expect(resolveDictate("title")).toEqual({ kind: "title" });
    const opts: DictateOptions = { kind: "prose", taskId: "t1", projectWords: ["a"] };
    expect(resolveDictate(opts)).toBe(opts);
    expect(resolveDictate(null)).toBeNull();
    expect(resolveDictate(undefined)).toBeNull();
  });

  test("dictationSupported needs navigator.mediaDevices.getUserMedia", () => {
    expect(dictationSupported()).toBe(true);
    setGetUserMedia(false);
    expect(dictationSupported()).toBe(false);
    Object.defineProperty(nav, "mediaDevices", { value: {}, configurable: true });
    expect(dictationSupported()).toBe(false);
  });
});

/** The `disabled` attribute on the button (the class list has `disabled:` variants, which must not count). */
const buttonDisabled = (html: string): boolean => /<button[^>]*\sdisabled=""/.test(html);

describe("the mic, by state", () => {
  const el = {} as HTMLInputElement;
  const ref = { current: el } as React.RefObject<HTMLInputElement | null>;
  const mic = (placement: DictationMicPlacement = "textarea", fieldRef: React.RefObject<HTMLInputElement | null> = ref) =>
    h(<DictationMic fieldRef={fieldRef} options={{ kind: "prose" }} placement={placement} />);

  test("idle: a button named Dictate, titled with the chord, with no popover marker and no pill", () => {
    const html = mic();
    expect(html).toContain('type="button"');
    expect(html).toContain('data-testid="dictation-mic"');
    expect(html).toContain('aria-label="Dictate"');
    expect(html).toContain('title="Dictate (Cmd+D, or Space in an empty field)"');
    expect(html).not.toContain("aria-pressed");
    expect(html).not.toContain("aria-disabled");
    expect(buttonDisabled(html)).toBe(false);
    expect(html).not.toContain("data-popover-open");
    expect(html).not.toContain("data-popover-keys");
    expect(html).not.toContain("dictation-recording");
    expect(html).not.toContain("dictation-timer");
  });

  test("off macOS the chord in the title is Ctrl+D", () => {
    setPlatform("Win32");
    expect(mic()).toContain('title="Dictate (Ctrl+D, or Space in an empty field)"');
  });

  test("starting: the press is answered with the recording look at once, no Starting… label and no running timer", () => {
    setRecordingState({ phase: "starting", kind: "prose", targetEl: el });
    const html = mic();
    expect(html).toContain('aria-label="Stop dictation"');
    expect(html).toContain('title="Stop dictation (Escape cancels)"');
    expect(html).toContain('data-testid="dictation-level"');
    expect(html).toContain('data-testid="dictation-opening"');
    expect(html).toContain("0:00");
    expect(html).not.toContain("Starting…");
    expect(html).toContain('data-popover-open=""');
    expect(html).toContain('data-popover-keys="escape-only"');
    expect(html).toContain('data-phase="starting"');
    expect(html).toContain('data-testid="dictation-recording"');
    expect(html).not.toContain("dictation-timer");
  });

  // R5-M1: the Escape listener looks for any popover that is NOT the pill, so the pill must name its own marker, and only while it carries it.
  test("R5-M1: `data-dictation-pill` is on the pill exactly while it carries the popover marker", () => {
    const states = [
      { phase: "idle" },
      { phase: "starting", kind: "prose", targetEl: el },
      { phase: "recording", kind: "prose", targetEl: el, seconds: 3 },
      { phase: "transcribing", kind: "prose", targetEl: el },
    ] as const;
    const seen: Array<[string, boolean, boolean]> = [];
    for (const state of states) {
      setRecordingState({ ...state });
      const html = mic();
      seen.push([state.phase, html.includes("data-dictation-pill"), html.includes('data-popover-open=""')]);
    }
    expect(seen).toEqual([
      ["idle", false, false],
      ["starting", true, true],
      ["recording", true, true],
      ["transcribing", true, true],
    ]);
  });

  test("recording on this field: Stop dictation, the marker, a level meter and the elapsed time as a timer", () => {
    setRecordingState({ phase: "recording", kind: "prose", targetEl: el, seconds: 75 });
    const html = mic();
    expect(html).toContain('aria-label="Stop dictation"');
    expect(html).toContain('data-popover-open=""');
    expect(html).toContain('data-popover-keys="escape-only"');
    expect(html).toContain('data-phase="recording"');
    expect(html).toContain('data-testid="dictation-level"');
    expect(html).toContain('role="timer"');
    expect(html).toContain('aria-live="off"');
    expect(html).toContain(">1:15<");
    expect(html).toContain("Recording");
    expect(html).not.toContain("data-countdown");
    expect(html).not.toContain("One minute left");
    expect(html).not.toContain("text-warning");
  });

  test("the last minute counts down in the warning tone and is announced once", () => {
    for (const [seconds, shown] of [[540, "1:00"], [545, "0:55"], [599, "0:01"], [600, "0:00"]] as const) {
      __resetDictationStoreForTests();
      setRecordingState({ phase: "recording", kind: "prose", targetEl: el, seconds });
      const html = mic();
      expect(html).toContain(`>${shown}<`);
      expect(html).toContain("data-countdown");
      expect(html).toContain("text-warning");
      expect(html).toContain("One minute left");
    }
  });

  test("transcribing: a spinner, 'Transcribing', still escapable, pressed-looking but not disabled", () => {
    setRecordingState({ phase: "transcribing", kind: "prose", targetEl: el });
    const html = mic();
    expect(html).toContain('aria-label="Transcribing"');
    expect(html).toContain('title="Transcribing (Escape cancels)"');
    expect(html).toContain("Transcribing…");
    expect(html).toContain("animate-spin");
    expect(html).toContain('aria-disabled="true"');
    expect(buttonDisabled(html)).toBe(false);
    expect(html).toContain('data-popover-open=""');
    expect(html).not.toContain("dictation-timer");
  });

  test("another field's session: this mic is disabled, titled to say why, and carries no marker or pill", () => {
    setRecordingState({ phase: "recording", kind: "prose", targetEl: {} as HTMLInputElement, seconds: 3 });
    const html = mic();
    expect(buttonDisabled(html)).toBe(true);
    expect(html).toContain('title="Dictation is already running in another field"');
    expect(html).toContain('aria-label="Dictate"');
    expect(html).toContain('aria-disabled="true"');
    expect(html).not.toContain("data-popover-open");
    expect(html).not.toContain("dictation-recording");
    expect(html).not.toContain("dictation-timer");
  });

  test("a mic whose field has not attached yet is never 'mine'", () => {
    setRecordingState({ phase: "recording", kind: "prose", targetEl: el, seconds: 3 });
    const html = mic("textarea", { current: null });
    expect(buttonDisabled(html)).toBe(true);
    expect(html).not.toContain("data-popover-open");
  });

  test("the level meter follows the store's level and is static-sized when it is silent", () => {
    setRecordingState({ phase: "recording", kind: "prose", targetEl: el, seconds: 1 });
    const heights = (html: string) => [...html.matchAll(/style="height:(\d+)%"/g)].map((m) => Number(m[1]));
    expect(heights(mic())).toEqual([20, 20, 20, 20]);
    setLevel(1);
    expect(heights(mic())).toEqual([64, 100, 84, 60]);
  });

  test("placements: where the button sits in its field", () => {
    expect(mic("textarea")).toContain("absolute bottom-1.5 right-1.5");
    expect(mic("textarea-resizable")).toContain("absolute bottom-4 right-1.5");
    expect(mic("input")).toContain("absolute right-1.5 top-1/2 -translate-y-1/2");
    const inline = mic("inline");
    expect(inline).toContain("-mr-1.5 shrink-0");
    expect(inline).not.toContain("absolute");
  });
});

describe("the field registry behind Cmd+D", () => {
  function Probe(props: { options: DictateOptions | null; forwarded: React.ForwardedRef<HTMLTextAreaElement>; out: { setRef?: (el: HTMLTextAreaElement | null) => void; elRef?: React.RefObject<HTMLTextAreaElement | null> } }): React.ReactElement {
    const f = useDictationField<HTMLTextAreaElement>(props.forwarded, props.options);
    props.out.setRef = f.setRef;
    props.out.elRef = f.elRef;
    return <Text>probe</Text>;
  }
  const fake = (): HTMLTextAreaElement => ({}) as HTMLTextAreaElement;

  test("an element is registered with its latest options, even after a re-render with new ones", () => {
    const out: Parameters<typeof Probe>[0]["out"] = {};
    const el = fake();
    const app = render(<Probe options={{ kind: "prose", taskId: "t1" }} forwarded={null} out={out} />);
    out.setRef!(el);
    expect(getDictationFieldOptions(el)).toEqual({ kind: "prose", taskId: "t1" });
    expect(out.elRef!.current).toBe(el);
    app.rerender(<Probe options={{ kind: "prose", taskId: "t2", sinkId: "s" }} forwarded={null} out={out} />);
    expect(getDictationFieldOptions(el)).toEqual({ kind: "prose", taskId: "t2", sinkId: "s" });
    app.unmount();
  });

  test("an unregistered element, null and undefined have no options", () => {
    expect(getDictationFieldOptions(fake())).toBeNull();
    expect(getDictationFieldOptions(null)).toBeNull();
    expect(getDictationFieldOptions(undefined)).toBeNull();
  });

  test("a field with no mic (options null) answers null, and the ref is released when the element goes", () => {
    const out: Parameters<typeof Probe>[0]["out"] = {};
    const el = fake();
    const app = render(<Probe options={null} forwarded={null} out={out} />);
    out.setRef!(el);
    expect(getDictationFieldOptions(el)).toBeNull();
    app.rerender(<Probe options={{ kind: "title" }} forwarded={null} out={out} />);
    expect(getDictationFieldOptions(el)).toEqual({ kind: "title" });
    out.setRef!(null);
    expect(getDictationFieldOptions(el)).toBeNull();
    expect(out.elRef!.current).toBeNull();
    app.unmount();
  });

  test("swapping the element forgets the old one", () => {
    const out: Parameters<typeof Probe>[0]["out"] = {};
    const a = fake();
    const b = fake();
    const app = render(<Probe options={{ kind: "search" }} forwarded={null} out={out} />);
    out.setRef!(a);
    out.setRef!(b);
    expect(getDictationFieldOptions(a)).toBeNull();
    expect(getDictationFieldOptions(b)).toEqual({ kind: "search" });
    app.unmount();
  });

  test("the caller's forwarded ref still gets the element, as a function or as an object", () => {
    const el = fake();
    const seen: Array<HTMLTextAreaElement | null> = [];
    const out1: Parameters<typeof Probe>[0]["out"] = {};
    const app1 = render(<Probe options={{ kind: "prose" }} forwarded={(x) => void seen.push(x)} out={out1} />);
    out1.setRef!(el);
    out1.setRef!(null);
    expect(seen).toEqual([el, null]);
    app1.unmount();

    const objectRef = { current: null } as React.MutableRefObject<HTMLTextAreaElement | null>;
    const out2: Parameters<typeof Probe>[0]["out"] = {};
    const app2 = render(<Probe options={{ kind: "prose" }} forwarded={objectRef} out={out2} />);
    out2.setRef!(el);
    expect(objectRef.current).toBe(el);
    app2.unmount();
  });
});

// ---------------------------------------------------------------------------
// The pointer handlers, driven through the component
// ---------------------------------------------------------------------------
//
// `bun test` has no DOM, so the real component is mounted in a bare react-reconciler host that only records
// each element's type, props and children. A handler is then called with a fake pointer event, exactly the
// way React calls the prop. The controller, the store and the capture seam are the real ones.

interface HostNode {
  type: string;
  props: Record<string, unknown>;
  children: Array<HostNode | { text: string }>;
}

let hostPriority: unknown = NoEventPriority;
const hostConfig = {
  supportsMutation: true,
  supportsPersistence: false,
  supportsHydration: false,
  isPrimaryRenderer: true,
  noTimeout: -1,
  scheduleTimeout: setTimeout,
  cancelTimeout: clearTimeout,
  getRootHostContext: () => ({}),
  getChildHostContext: (ctx: unknown) => ctx,
  prepareForCommit: () => null,
  resetAfterCommit() {},
  preparePortalMount() {},
  clearContainer() {},
  shouldSetTextContent: () => false,
  createInstance: (type: string, props: Record<string, unknown>): HostNode => ({ type, props, children: [] }),
  createTextInstance: (text: string) => ({ text }),
  finalizeInitialChildren: () => false,
  appendInitialChild: (p: HostNode, c: HostNode) => void p.children.push(c),
  appendChild: (p: HostNode, c: HostNode) => void p.children.push(c),
  appendChildToContainer: (p: HostNode, c: HostNode) => void p.children.push(c),
  insertBefore: (p: HostNode, c: HostNode, before: HostNode) => void p.children.splice(p.children.indexOf(before), 0, c),
  insertInContainerBefore: (p: HostNode, c: HostNode, before: HostNode) => void p.children.splice(p.children.indexOf(before), 0, c),
  removeChild: (p: HostNode, c: HostNode) => void p.children.splice(p.children.indexOf(c), 1),
  removeChildFromContainer: (p: HostNode, c: HostNode) => void p.children.splice(p.children.indexOf(c), 1),
  commitUpdate: (node: HostNode, _type: string, _old: unknown, props: Record<string, unknown>) => void (node.props = props),
  commitTextUpdate: (node: { text: string }, _old: string, text: string) => void (node.text = text),
  getPublicInstance: (i: unknown) => i,
  setCurrentUpdatePriority: (p: unknown) => void (hostPriority = p),
  getCurrentUpdatePriority: () => hostPriority,
  resolveUpdatePriority: () => (hostPriority !== NoEventPriority ? hostPriority : DefaultEventPriority),
  maySuspendCommit: () => false,
  shouldAttemptEagerTransition: () => false,
  trackSchedulerEvent() {},
  resolveEventType: () => null,
  resolveEventTimeStamp: () => -1.1,
  requestPostPaintCallback() {},
  detachDeletedInstance() {},
  beforeActiveInstanceBlur() {},
  afterActiveInstanceBlur() {},
  prepareScopeUpdate() {},
  getInstanceFromNode: () => null,
  getInstanceFromScope: () => null,
  NotPendingTransition: null,
  resetFormInstance() {},
};
const hostReconciler = createReconciler(hostConfig);

interface Mounted {
  root: HostNode;
  unmount(): void;
}
function mountHost(element: React.ReactElement): Mounted {
  const root: HostNode = { type: "root", props: {}, children: [] };
  const container = hostReconciler.createContainer(root, 1, null, false, null, "t", () => {}, () => {}, () => {}, () => {}, null);
  hostReconciler.updateContainerSync(element, container, null, null);
  hostReconciler.flushSyncWork();
  return {
    root,
    unmount() {
      hostReconciler.updateContainerSync(null, container, null, null);
      hostReconciler.flushSyncWork();
    },
  };
}
function findHost(node: HostNode, testId: string): HostNode | null {
  if (node.props["data-testid"] === testId) return node;
  for (const c of node.children) {
    if ("type" in c) {
      const hit = findHost(c, testId);
      if (hit) return hit;
    }
  }
  return null;
}
/** Let the reconciler's scheduled work (state updates made by a handler) run. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r));
  hostReconciler.flushSyncWork();
};

const READY_STATUS: DictationStatus = {
  helper: "ok",
  settings: { enabled: true, model: "turbo", language: "auto", words: [] },
  models: [
    { id: "turbo", state: "ready", receivedBytes: 0 },
    { id: "small", state: "absent", receivedBytes: 0 },
  ],
};

describe("the pointer handlers", () => {
  let now = 1000;
  let timers: Map<number, () => void>;
  let nextTimer = 1;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let mounted: Mounted;
  let button: HostNode;
  let field: HTMLTextAreaElement;
  /** What `setPointerCapture` did on the current button; `hasPointerCapture` answers from it. */
  let captured: boolean;
  /** Whether the platform really captures: `false` models a pointer whose capture was lost or refused. */
  let captureWorks: boolean;

  const fire = async (name: string, over: Record<string, unknown> = {}): Promise<void> => {
    const handler = button.props[name] as ((e: unknown) => void) | undefined;
    expect(typeof handler, `the mic has no ${name} handler`).toBe("function");
    handler!({
      pointerType: "mouse",
      button: 0,
      pointerId: 7,
      timeStamp: now,
      preventDefault() {},
      currentTarget: {
        setPointerCapture() { captured = captureWorks; },
        hasPointerCapture: () => captured,
      },
      ...over,
    });
    await settle();
    // The tree may have re-rendered into a fresh button element.
    button = findHost(mounted.root, "dictation-mic")!;
  };
  /** The timers the component armed through the global `setTimeout`, run now (a test fires them when it decides 250 ms passed). */
  const runTimers = (): void => {
    const due = [...timers.values()];
    timers.clear();
    for (const fn of due) fn();
  };

  beforeEach(async () => {
    now = 1000;
    timers = new Map();
    captured = false;
    captureWorks = true;
    __resetControllerForTests();
    __resetDictationStoreForTests();
    // The controller's own timers never fire (the tick is not needed); its clock is the test's.
    __setControllerDepsForTests({ now: () => now, setTimeout: () => 0, clearTimeout: () => undefined, randomId: () => "req" });
    // A capture that never opens keeps a session in "starting" for as long as the test looks at it.
    setCaptureFactory(() => new Promise(() => {}));
    __setDictationApiForTests({
      getDictation: async () => READY_STATUS,
      warmDictation: async () => undefined,
    } as unknown as DictationApi);
    await refreshStatus();
    globalThis.setTimeout = ((fn: () => void) => {
      const id = nextTimer++;
      timers.set(id, fn);
      return id;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((id: number) => void timers.delete(id)) as unknown as typeof clearTimeout;
    field = {} as HTMLTextAreaElement;
    mounted = mountHost(<DictationMic fieldRef={{ current: field }} options={{ kind: "prose" }} placement="textarea" />);
    button = findHost(mounted.root, "dictation-mic")!;
    expect(button).not.toBeNull();
  });
  afterEach(() => {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    mounted.unmount();
    setCaptureFactory(null);
    __setDictationApiForTests(null);
    __resetControllerForTests();
    __resetDictationStoreForTests();
  });

  /** A session the chord started: the user holds Cmd+D (past the hold line), the pointer then crosses the mic. */
  const startByKeys = (): void => {
    startDictation({ el: field, kind: "prose" }, "keys");
    expect(getDictationPhase()).toBe("starting");
    now += DICTATION_LIMITS.holdMs + 100;
  };

  test("R-M3: a session the chord started is not released by the pointer crossing, leaving or lifting on the mic", async () => {
    for (const name of ["onPointerLeave", "onPointerUp", "onPointerCancel", "onLostPointerCapture"]) {
      __resetControllerForTests();
      __setControllerDepsForTests({ now: () => now, setTimeout: () => 0, clearTimeout: () => undefined, randomId: () => "req" });
      startByKeys();
      await fire(name);
      expect(getDictationPhase(), `${name} released a press this button never saw`).toBe("starting");
    }
  });

  test("R-M3 sibling: a right click's pointerup on the mic is not a release either", async () => {
    startByKeys();
    await fire("onPointerDown", { button: 2 });
    await fire("onPointerUp", { button: 2 });
    expect(getDictationPhase()).toBe("starting");
  });

  test("R-M3: a press of the mic's own is released by its pointerup, past the hold line", async () => {
    await fire("onPointerDown");
    expect(getDictationPhase()).toBe("starting");
    now += DICTATION_LIMITS.holdMs + 100;
    await fire("onPointerUp");
    expect(getDictationPhase()).toBe("idle");
  });

  test("R-M3: a press of the mic's own whose capture was lost is released when the pointer leaves", async () => {
    captureWorks = false;
    await fire("onPointerDown");
    now += DICTATION_LIMITS.holdMs + 100;
    await fire("onPointerLeave");
    expect(getDictationPhase()).toBe("idle");
  });

  test("a captured pointer leaving the button is not a release; the pointerup is", async () => {
    await fire("onPointerDown");
    now += DICTATION_LIMITS.holdMs + 100;
    await fire("onPointerLeave");
    expect(getDictationPhase()).toBe("starting");
    await fire("onPointerUp");
    expect(getDictationPhase()).toBe("idle");
  });

  test("R-M3: after its own release the button no longer reacts to a later chord session's pointer events", async () => {
    await fire("onPointerDown");
    now += DICTATION_LIMITS.holdMs + 100;
    await fire("onPointerUp");
    expect(getDictationPhase()).toBe("idle");
    startByKeys();
    await fire("onPointerLeave");
    await fire("onLostPointerCapture");
    expect(getDictationPhase()).toBe("starting");
  });

  test("R-S8: a quick return to the button is not undone by the first click's 250 ms timer", async () => {
    // Click one: down, up, click. The recording is up and listening.
    await fire("onPointerDown");
    await fire("onPointerUp");
    await fire("onClick");
    expect(getDictationPhase()).toBe("starting");
    // Click two comes back before 250 ms are over: the second press stops it, and the first timer fires while the pointer is down.
    await fire("onPointerDown");
    expect(getDictationPhase()).toBe("idle");
    runTimers();
    await fire("onPointerUp");
    await fire("onClick");
    // One click, one action: nothing started again.
    expect(getDictationPhase()).toBe("idle");
  });

  test("R-S7: the press and the release carry the events' own times, so a stalled main thread cannot turn a tap into a hold", async () => {
    await fire("onPointerDown", { timeStamp: 5000 });
    expect(getDictationPhase()).toBe("starting");
    // The page froze for two seconds between the two events; the events themselves were 90 ms apart.
    now += 2000;
    await fire("onPointerUp", { timeStamp: 5090 });
    expect(getDictationPhase()).toBe("starting");
  });
});

// ---------------------------------------------------------------------------
// R2-M3: the run panel's composer is one element for every task
// ---------------------------------------------------------------------------

describe("R2-M3 a composer that shows another task shows no pill and no Escape marker for this session", () => {
  const el = {} as HTMLTextAreaElement;
  const ref = { current: el } as React.RefObject<HTMLTextAreaElement | null>;
  const composerOf = (taskId: string) =>
    h(<DictationMic fieldRef={ref} options={{ kind: "prose", taskId }} placement="textarea" />);

  test("a transcription for task t1, the composer now shows t2: the mic is the plain, disabled one", () => {
    setRecordingState({ phase: "transcribing", kind: "prose", targetEl: el, taskId: "t1" });
    const html = composerOf("t2");
    expect(html).not.toContain("data-popover-open");
    expect(html).not.toContain("data-popover-keys");
    expect(html).not.toContain("dictation-recording");
    expect(html).not.toContain("Transcribing…");
    expect(html).not.toContain("Escape cancels");
    expect(buttonDisabled(html)).toBe(true);
    expect(html).toContain('title="Dictation is already running in another field"');
  });

  test("positive control: the composer shows t1, the session's task: the pill and the marker are there", () => {
    setRecordingState({ phase: "transcribing", kind: "prose", targetEl: el, taskId: "t1" });
    const html = composerOf("t1");
    expect(html).toContain('data-popover-open=""');
    expect(html).toContain('title="Transcribing (Escape cancels)"');
    expect(html).toContain("Transcribing…");
  });

  test("R3-S2: the store says the transcription is out of view: no Escape marker and no 'Escape cancels', whatever the mic rendered before", () => {
    setRecordingState({ phase: "transcribing", kind: "prose", targetEl: el, taskId: "t1" });
    expect(composerOf("t1")).toContain('data-popover-open=""');
    setRecordingState({ outOfView: true });
    const html = composerOf("t1");
    expect(html).not.toContain("data-popover-open");
    expect(html).not.toContain("Escape cancels");
    expect(html).toContain("dictation-recording"); // the pill is still this session's
    setRecordingState({ outOfView: false });
    expect(composerOf("t1")).toContain('data-popover-open=""');
  });

  describe("with a real session (the controller decides whether Escape cancels)", () => {
    afterEach(() => teardownHarness());

    async function transcribingFor(taskId: string) {
      const hn = setupHarness();
      const field = new FakeField("");
      field.dataset.dictationTask = taskId;
      field.focus();
      const off = registerTaskSink(taskId, { append: () => undefined, adopt: () => undefined });
      await dictateAndStop(hn, field, { taskId });
      const fieldRef = { current: field as unknown as HTMLTextAreaElement } as React.RefObject<HTMLTextAreaElement | null>;
      const mic = (shown: string) => h(<DictationMic fieldRef={fieldRef} options={{ kind: "prose", taskId: shown }} placement="textarea" />);
      return { hn, field, off, mic };
    }

    test("the marker and the 'Escape cancels' text exist only while Escape does cancel", async () => {
      const t = await transcribingFor("t1");
      let html = t.mic("t1");
      expect(html).toContain('data-popover-open=""');
      expect(html).toContain("Escape cancels");

      t.off(); // the run panel stopped showing the task, but the element stays (a model of a panel that kept its composer)
      await t.hn.clock.advance(300); // the watch detaches the transcription: its text is on its way to a draft
      html = t.mic("t1");
      expect(html).toContain("dictation-recording"); // the pill is still this session's
      expect(html).not.toContain("data-popover-open"); // but Escape no longer takes it, so it must not claim the key
      expect(html).not.toContain("Escape cancels");

      registerTaskSink("t1", { append: () => undefined, adopt: () => undefined }); // the user returned to the task
      // The controller notices on its next tick (R3-S2: `outOfView` is store state now, so the marker comes back with it).
      await t.hn.clock.advance(300);
      html = t.mic("t1");
      expect(html).toContain('data-popover-open=""');
      expect(html).toContain("Escape cancels");
    });

    test("the composer switched to t2: no pill, no marker; back to t1: both are back", async () => {
      const t = await transcribingFor("t1");
      t.field.dataset.dictationTask = "t2";
      let html = t.mic("t2");
      expect(html).not.toContain("data-popover-open");
      expect(html).not.toContain("dictation-recording");
      expect(buttonDisabled(html)).toBe(true);
      t.field.dataset.dictationTask = "t1";
      html = t.mic("t1");
      expect(html).toContain('data-popover-open=""');
      expect(html).toContain("dictation-recording");
    });
  });
});

describe("the placeholder says Space talks", () => {
  test("dictationPlaceholder appends the hint, on its own line for a multi-line text, and only while the field takes input", () => {
    expect(dictationPlaceholder("Short description", true)).toBe("Short description · Space to talk");
    expect(dictationPlaceholder("Describe it…  ", true)).toBe("Describe it… · Space to talk");
    expect(dictationPlaceholder("Line one\nLine two", true)).toBe("Line one\nLine two\nSpace to talk");
    expect(dictationPlaceholder(undefined, true)).toBe("Press Space to talk");
    expect(dictationPlaceholder("", true)).toBe("Press Space to talk");
    expect(dictationPlaceholder("Short description", false)).toBe("Short description");
    expect(dictationPlaceholder(undefined, false)).toBeUndefined();
  });

  test("every primitive with the mic shows it; without dictate, disabled, or with dictation off it does not", () => {
    expect(h(<Textarea placeholder="Message" dictate="prose" />)).toContain('placeholder="Message · Space to talk"');
    expect(h(<Input placeholder="Title" dictate="title" />)).toContain('placeholder="Title · Space to talk"');
    expect(h(<SearchInput value="" onValueChange={() => undefined} placeholder="Search tasks" dictate="search" />)).toContain('placeholder="Search tasks · Space to talk"');
    expect(h(<Textarea placeholder="Message" />)).toContain('placeholder="Message"');
    expect(h(<Textarea placeholder="Message" dictate={null} />)).toContain('placeholder="Message"');
    expect(h(<Textarea placeholder="Message" dictate="prose" disabled />)).toContain('placeholder="Message"');
    expect(h(<Input type="password" placeholder="Secret" dictate="title" />)).toContain('placeholder="Secret"');
    setGetUserMedia(false);
    expect(h(<Textarea placeholder="Message" dictate="prose" />)).toContain('placeholder="Message"');
  });
});
