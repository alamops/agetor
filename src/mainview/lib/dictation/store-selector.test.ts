// useDictationSelector re-renders a component only when its slice changes.
// Rendered through ink-testing-library's reconciler: there is no DOM harness,
// but a hook with useSyncExternalStore behaves the same on any renderer.
import { afterEach, describe, expect, test } from "bun:test";
import React from "react";
import { render } from "ink-testing-library";
import { Text } from "ink";
import {
  __resetDictationStoreForTests,
  createSelectorReader,
  getDictationSnapshot,
  setRecordingState,
  shallowEqual,
  useDictationSelector,
} from "./store.ts";

afterEach(() => __resetDictationStoreForTests());

describe("createSelectorReader", () => {
  test("keeps the previous selection while the slice is equal", () => {
    const read = createSelectorReader(getDictationSnapshot, () => (s) => ({ phase: s.recording.phase }), shallowEqual);
    const a = read();
    setRecordingState({ seconds: 3 });
    expect(read()).toBe(a);
    setRecordingState({ phase: "recording" });
    expect(read()).not.toBe(a);
    expect(read().phase).toBe("recording");
  });
});

describe("useDictationSelector", () => {
  test("an idle mic does not render for another field's timer ticks", async () => {
    const settle = () => new Promise((r) => setTimeout(r, 60));
    const target = {} as HTMLTextAreaElement;
    const other = {} as HTMLTextAreaElement;
    let idleRenders = 0;
    let mineRenders = 0;
    const slice = (el: unknown) => (s: ReturnType<typeof getDictationSnapshot>) => {
      const r = s.recording;
      const mine = r.phase !== "idle" && r.targetEl === el;
      return { phase: r.phase, mine, seconds: mine ? r.seconds : 0 };
    };
    function Idle() {
      const v = useDictationSelector(slice(other), shallowEqual);
      idleRenders++;
      return React.createElement(Text, null, `idle:${v.phase}:${v.mine}`);
    }
    function Mine() {
      const v = useDictationSelector(slice(target), shallowEqual);
      mineRenders++;
      return React.createElement(Text, null, `mine:${v.seconds}`);
    }
    const app = render(React.createElement(React.Fragment, null, React.createElement(Idle), React.createElement(Mine)));
    setRecordingState({ phase: "recording", targetEl: target, seconds: 0 });
    await settle();
    const idleAfterStart = idleRenders;
    const mineAfterStart = mineRenders;
    for (let s = 1; s <= 5; s++) {
      setRecordingState({ seconds: s });
      await settle();
    }
    expect(app.lastFrame()).toContain("mine:5");
    expect(idleRenders).toBe(idleAfterStart);
    expect(mineRenders).toBeGreaterThan(mineAfterStart);
    app.unmount();
  });
});
