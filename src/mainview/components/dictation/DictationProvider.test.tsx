// What Cmd+D knows about the focused field (docs/plans/agetor-whisper.md §4.5): the
// provider builds a `DictationTarget` from the options its field registered, so the
// chord carries the same task id, sink id, project words and title the mic does.
import { describe, expect, test } from "bun:test";
import * as React from "react";
import { render } from "ink-testing-library";
import { Text } from "ink";
import { dictationTargetFor } from "./DictationProvider.tsx";
import { useDictationField, type DictateOptions } from "./DictationMic.tsx";

function Probe(props: { options: DictateOptions | null; out: { setRef?: (el: HTMLTextAreaElement | null) => void } }): React.ReactElement {
  props.out.setRef = useDictationField<HTMLTextAreaElement>(null, props.options).setRef;
  return <Text>probe</Text>;
}

function registered(options: DictateOptions | null): { el: HTMLTextAreaElement; out: { setRef?: (el: HTMLTextAreaElement | null) => void }; unmount(): void; rerender(o: DictateOptions | null): void } {
  const out: { setRef?: (el: HTMLTextAreaElement | null) => void } = {};
  const el = {} as HTMLTextAreaElement;
  const app = render(<Probe options={options} out={out} />);
  out.setRef!(el);
  return { el, out, unmount: () => app.unmount(), rerender: (o) => app.rerender(<Probe options={o} out={out} />) };
}

describe("dictationTargetFor", () => {
  test("a field that never registered gets no chord", () => {
    expect(dictationTargetFor({} as HTMLTextAreaElement, "prose")).toBeNull();
  });

  test("a field registered without a mic (null options) gets no chord either", () => {
    const f = registered(null);
    expect(dictationTargetFor(f.el, "prose")).toBeNull();
    f.unmount();
  });

  test("carries the element and the kind the shortcut matched on", () => {
    const f = registered({ kind: "prose" });
    const t = dictationTargetFor(f.el, "title")!;
    expect(t.el).toBe(f.el);
    // The element's own mark is what the shortcut matched; it wins over the registered kind.
    expect(t.kind).toBe("title");
    f.unmount();
  });

  test("carries every option the field registered: task id, sink id, project words, title", () => {
    const taskTitle = () => "Fix login";
    const f = registered({ kind: "prose", taskId: "t1", sinkId: "s1", projectWords: ["agetor", "main"], taskTitle });
    const t = dictationTargetFor(f.el, "prose")!;
    expect(t.taskId).toBe("t1");
    expect(t.sinkId).toBe("s1");
    expect(t.projectWords).toEqual(["agetor", "main"]);
    expect(t.taskTitle).toBe(taskTitle);
    f.unmount();
  });

  test("an option a field does not have is absent from the target, not undefined", () => {
    const f = registered({ kind: "search" });
    const t = dictationTargetFor(f.el, "search")!;
    expect(Object.keys(t).sort()).toEqual(["el", "kind"]);
    f.unmount();
  });

  test("it reads the options of the field's latest render", () => {
    const f = registered({ kind: "prose", taskId: "t1" });
    f.rerender({ kind: "prose", taskId: "t2", projectWords: ["new"] });
    const t = dictationTargetFor(f.el, "prose")!;
    expect(t.taskId).toBe("t2");
    expect(t.projectWords).toEqual(["new"]);
    f.unmount();
  });

  test("a field that is unregistered when it unmounts gets no chord", () => {
    const f = registered({ kind: "prose" });
    f.out.setRef!(null);
    expect(dictationTargetFor(f.el, "prose")).toBeNull();
    f.unmount();
  });
});
