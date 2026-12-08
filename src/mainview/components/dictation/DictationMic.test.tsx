// The mic button, its recording pill and the field plumbing (docs/plans/agetor-whisper.md
// §4.5, §7.2). No DOM in `bun test`: markup is rendered statically for each store state,
// and the hook that registers a field is driven through a reconciler.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { render } from "ink-testing-library";
import { Text } from "ink";
import { DICTATION_LIMITS } from "../../../shared/dictation.ts";
import {
  __resetDictationStoreForTests,
  setLevel,
  setRecordingState,
} from "../../lib/dictation/store.ts";
import {
  DictationMic,
  countdownSeconds,
  dictationSupported,
  formatClock,
  getDictationFieldOptions,
  resolveDictate,
  useDictationField,
  type DictateOptions,
  type DictationMicPlacement,
} from "./DictationMic.tsx";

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
    expect(html).toContain('title="Dictate (Cmd+D)"');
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
    expect(mic()).toContain('title="Dictate (Ctrl+D)"');
  });

  test("starting: Stop dictation with its escape hint, a starting label, the popover marker", () => {
    setRecordingState({ phase: "starting", kind: "prose", targetEl: el });
    const html = mic();
    expect(html).toContain('aria-label="Stop dictation"');
    expect(html).toContain('title="Stop dictation (Escape cancels)"');
    expect(html).toContain("Starting…");
    expect(html).toContain('data-popover-open=""');
    expect(html).toContain('data-popover-keys="escape-only"');
    expect(html).toContain('data-phase="starting"');
    expect(html).toContain('data-testid="dictation-recording"');
    expect(html).not.toContain("dictation-timer");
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
