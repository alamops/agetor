// R2-M1 (docs/plans/agetor-whisper-review-2.md): a tracked submit counts as settled only once React has committed the
// clear or the unmount that ends it. These tests mount REAL components (hooks, state updates after an `await`, a parent
// that closes a form) in a react-reconciler host with react-dom's own scheduling (a concurrent root: an update made
// outside an event renders in a scheduler task, after the promise chain that made it), run the real controller against
// them and look at what the field and the state hold at the end. A fake field that clears synchronously (the older
// `dictation-fields.test.ts` model) cannot show the bug: the clear is committed before the words are placed.
//
// `bun test` has no DOM, so the host records elements; a `<textarea>` is a `FakeField` (the controller's own fake) that
// also behaves like a controlled textarea: an insert fires `onChange` as a discrete event, and the DOM value is put
// back to the prop when the handler did not take it.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as React from "react";
// @ts-expect-error react-reconciler ships no types here (@types/react-reconciler is not installed)
import createReconciler from "react-reconciler";
// @ts-expect-error see above
import { DefaultEventPriority, NoEventPriority } from "react-reconciler/constants.js";
import { FakeField, deferred, dictateAndStop, flush, said, setupHarness, startRecording, teardownHarness, type Harness } from "../../dictation-harness.ts";
import { registerSink } from "./controller.ts";
import { CommitProbe, afterNextCommit, registerCommitProbe } from "./commit-probe.ts";
import { dictatedFieldsIn, trackSubmit, useSubmitScope } from "./submit-scope.ts";
import { getDictationSnapshot } from "./store.ts";

// ---------------------------------------------------------------------------------------------
// The host
// ---------------------------------------------------------------------------------------------

type Child = HostNode | HostField | { text: string };

class HostNode {
  isConnected = false;
  children: Child[] = [];
  constructor(
    readonly type: string,
    public props: Record<string, unknown>,
  ) {}
  /** The dictated fields below this node (`[data-dictation-kind]`), as the DOM answers `useSubmitScope`'s query. */
  querySelectorAll(_selector: string): HostField[] {
    const out: HostField[] = [];
    const walk = (n: HostNode): void => {
      for (const c of n.children) {
        if (c instanceof HostField) {
          if (c.dataset.dictationKind) out.push(c);
        } else if (c instanceof HostNode) walk(c);
      }
    };
    walk(this);
    return out;
  }
}

/** A controlled `<textarea>`: the controller's fake field plus React's side of the contract. */
class HostField extends FakeField {
  override isConnected = false;
  constructor(public props: Record<string, unknown>) {
    super(typeof props["value"] === "string" ? props["value"] : "");
    this.isConnected = false;
    this.readProps();
    const inner = this.doc.execCommand;
    this.doc.execCommand = (cmd, ui, text) => {
      const done = inner(cmd, ui, text);
      this.fireChange();
      return done;
    };
  }
  readProps(): void {
    this.dataset = {
      ...(typeof this.props["data-dictation-kind"] === "string" ? { dictationKind: this.props["data-dictation-kind"] as string } : {}),
      ...(typeof this.props["data-dictation-task"] === "string" ? { dictationTask: this.props["data-dictation-task"] as string } : {}),
    };
  }
  /** The browser's `input` event reaching React: a discrete event, flushed at its end; a handler that left the state alone gets the DOM put back. */
  fireChange(): void {
    const onChange = this.props["onChange"];
    if (typeof onChange === "function") {
      host.flushSyncFromReconciler(() => (onChange as (e: unknown) => void)({ target: this, currentTarget: this, type: "change" }));
    }
    const controlled = this.props["value"];
    if (typeof controlled === "string" && this.value !== controlled) this.assign(controlled);
  }
  assign(value: string): void {
    this.value = value;
    this.selectionStart = this.selectionEnd = value.length;
  }
  override dispatchEvent(): boolean {
    this.inputs++;
    this.fireChange();
    return true;
  }
}

function setConnected(c: Child, on: boolean): void {
  if (c instanceof HostField) c.isConnected = on;
  else if (c instanceof HostNode) {
    c.isConnected = on;
    for (const k of c.children) setConnected(k, on);
  }
}

let hostPriority: unknown = NoEventPriority;
const hostConfig = {
  supportsMutation: true,
  supportsPersistence: false,
  supportsHydration: false,
  supportsMicrotasks: true,
  scheduleMicrotask: queueMicrotask,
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
  createInstance: (type: string, props: Record<string, unknown>): Child => (type === "textarea" ? new HostField(props) : new HostNode(type, props)),
  createTextInstance: (text: string) => ({ text }),
  finalizeInitialChildren: () => false,
  appendInitialChild: (p: HostNode, c: Child) => void p.children.push(c),
  appendChild: (p: HostNode, c: Child) => {
    p.children.push(c);
    setConnected(c, p.isConnected);
  },
  appendChildToContainer: (p: HostNode, c: Child) => {
    p.children.push(c);
    setConnected(c, true);
  },
  insertBefore: (p: HostNode, c: Child, before: Child) => {
    p.children.splice(p.children.indexOf(before), 0, c);
    setConnected(c, p.isConnected);
  },
  insertInContainerBefore: (p: HostNode, c: Child, before: Child) => {
    p.children.splice(p.children.indexOf(before), 0, c);
    setConnected(c, true);
  },
  removeChild: (p: HostNode, c: Child) => {
    p.children.splice(p.children.indexOf(c), 1);
    setConnected(c, false);
  },
  removeChildFromContainer: (p: HostNode, c: Child) => {
    p.children.splice(p.children.indexOf(c), 1);
    setConnected(c, false);
  },
  commitUpdate: (node: Child, _type: string, _old: unknown, props: Record<string, unknown>) => {
    if (node instanceof HostField) {
      node.props = props;
      node.readProps();
      if (typeof props["value"] === "string" && node.value !== props["value"]) node.assign(props["value"]);
    } else if (node instanceof HostNode) node.props = props;
  },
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
const host = createReconciler(hostConfig);

interface Mounted {
  root: HostNode;
  unmount(): void;
}
/** Mount synchronously (a first paint), then every later update is scheduled as in the app. */
function mount(element: React.ReactElement): Mounted {
  const root = new HostNode("root", {});
  root.isConnected = true;
  const container = host.createContainer(root, 1, null, false, null, "t", () => {}, () => {}, () => {}, () => {}, null);
  host.updateContainerSync(element, container, null, null);
  host.flushSyncWork();
  return {
    root,
    unmount() {
      host.updateContainerSync(null, container, null, null);
      host.flushSyncWork();
    },
  };
}

function firstField(root: HostNode): HostField {
  const f = root.querySelectorAll("[data-dictation-kind]")[0];
  if (!f) throw new Error("no dictated field is mounted");
  return f;
}

/** Let the scheduler's tasks and the promise chains run until `cond` holds. A condition that never holds is a failure, not a pass. */
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await new Promise<void>((r) => setImmediate(r));
  }
  throw new Error(`never happened: ${what}`);
}
/** A few more scheduler tasks, for the moment after the thing waited for. */
async function rounds(n = 12): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
}
/**
 * The submit answered: let React render and commit what the answer queued, and the controller place the words. Each round is a
 * macrotask, so the scheduler's render and passive-effect tasks and every promise chain behind them run in between. The
 * outcome is then read, whatever it is: the checks below name the right one and fail on the wrong one.
 */
const afterSubmit = (): Promise<void> => rounds(30);

const notices = () => getDictationSnapshot().notices;
const copies = (): string[] => notices().filter((n) => n.action?.type === "copy").map((n) => (n.action as { text: string }).text);

// ---------------------------------------------------------------------------------------------
// The forms (the end-of-submit shapes the review found, as real components)
// ---------------------------------------------------------------------------------------------

interface Probe {
  /** The form's latest React state for its text (what the next render shows), or `null` for a form that is not on screen. */
  text(): string | null;
  send(): Promise<void>;
}

/** RunPanel `send`, GitHub comment, label add: the request, then `setText("")`. */
function ClearingForm({ request, out, initial }: { request: () => Promise<void>; out: { current: Probe | null }; initial: string }): React.ReactElement {
  const scope = useSubmitScope();
  const [text, setText] = React.useState(initial);
  const textRef = React.useRef(text);
  textRef.current = text;
  out.current = {
    text: () => textRef.current,
    send: () =>
      scope.track(async () => {
        await request();
        setText("");
      }),
  };
  return (
    <div ref={scope.ref}>
      <textarea value={text} onChange={(e) => setText(e.target.value)} data-dictation-kind="prose" />
    </div>
  );
}

/** PlanDialog approve, agent form save: the request, then the parent closes the form. */
function ClosingForm({ request, out, initial }: { request: () => Promise<void>; out: { current: Probe | null }; initial: string }): React.ReactElement | null {
  const [open, setOpen] = React.useState(true);
  return open ? <ClosableBody onClose={() => setOpen(false)} request={request} out={out} initial={initial} /> : null;
}
function ClosableBody({ onClose, request, out, initial }: { onClose: () => void; request: () => Promise<void>; out: { current: Probe | null }; initial: string }): React.ReactElement {
  const scope = useSubmitScope();
  const [text, setText] = React.useState(initial);
  out.current = {
    text: () => text,
    send: () =>
      scope.track(async () => {
        await request();
        onClose();
      }),
  };
  return (
    <div ref={scope.ref}>
      <textarea value={text} onChange={(e) => setText(e.target.value)} data-dictation-kind="prose" />
    </div>
  );
}

/** A submit that changes no state at all (a no-op save): only the tracked promise ends it. */
function QuietForm({ request, out, initial }: { request: () => Promise<void>; out: { current: Probe | null }; initial: string }): React.ReactElement {
  const scope = useSubmitScope();
  const [text, setText] = React.useState(initial);
  const textRef = React.useRef(text);
  textRef.current = text;
  out.current = { text: () => textRef.current, send: () => scope.track(request) };
  return (
    <div ref={scope.ref}>
      <textarea value={text} onChange={(e) => setText(e.target.value)} data-dictation-kind="prose" />
    </div>
  );
}

/**
 * DiffDialog: a compose box that exists while lines are selected; Send clears the selection and the draft. `draft` outlives the
 * box, but the sink exists only while the box is on screen (R4-M1: a sink that outlived it took words into a message nobody could
 * see), so words that arrive after the box went end behind Copy, and a recording is cancelled with the "closed" notice.
 */
function DiffShape({ request, out, sinkId }: { request: () => Promise<void>; out: { current: (Probe & { selected(): boolean; deselect(): void }) | null }; sinkId: string }): React.ReactElement {
  const [selected, setSelected] = React.useState(true);
  const [draft, setDraft] = React.useState("my message");
  const draftRef = React.useRef(draft);
  draftRef.current = draft;
  const selectedRef = React.useRef(selected);
  selectedRef.current = selected;
  const composerRef = React.useRef<HostField | null>(null);
  React.useEffect(
    () => (selected ? registerSink(sinkId, (spoken) => setDraft((prev) => (prev ? `${prev} ${spoken}` : spoken))) : undefined),
    [sinkId, selected],
  );
  out.current = {
    text: () => draftRef.current,
    selected: () => selectedRef.current,
    deselect: () => setSelected(false), // the user clears the last selected line: the draft stays, the box goes
    send: () =>
      trackSubmit([sinkId, composerRef.current as unknown as Element | null], async () => {
        await request();
        // clearSelection()
        setSelected(false);
        setDraft("");
      }),
  };
  return (
    <div>
      {selected ? (
        <textarea ref={composerRef as never} value={draft} onChange={(e) => setDraft(e.target.value)} data-dictation-kind="prose" />
      ) : null}
    </div>
  );
}

/** SavedPromptsSection: the form is an object in the parent; Save closes it with `setForm(null)`, and a keystroke spreads the previous object. */
function SavedPromptShape({ request, out }: { request: () => Promise<void>; out: { current: { form(): unknown; send(): Promise<void> } | null } }): React.ReactElement {
  const [form, setForm] = React.useState<{ name: string; content: string } | null>({ name: "Checklist", content: "bug repro steps" });
  const formRef = React.useRef(form);
  formRef.current = form;
  const scope = useSubmitScope();
  out.current = {
    form: () => formRef.current,
    send: () =>
      scope.track(async () => {
        await request();
        setForm(null);
      }),
  };
  return (
    <div ref={scope.ref}>
      {form ? (
        <textarea
          value={form.content}
          onChange={(e) => {
            const content = e.target.value;
            setForm((f) => ({ ...(f as { name: string; content: string }), content }));
          }}
          data-dictation-kind="prose"
        />
      ) : null}
    </div>
  );
}

/** AdvanceForm after its reload: the form stays connected while it fades out, and its fields stop taking dictation (`dictate={present ? "prose" : null}`). */
function FadingForm({ request, out, initial }: { request: () => Promise<void>; out: { current: Probe | null }; initial: string }): React.ReactElement {
  const [present, setPresent] = React.useState(true);
  const scope = useSubmitScope();
  const [text, setText] = React.useState(initial);
  const textRef = React.useRef(text);
  textRef.current = text;
  out.current = {
    text: () => textRef.current,
    send: () =>
      scope.track(async () => {
        await request();
        setPresent(false); // the exit starts: the element stays on the page
      }),
  };
  return (
    <div ref={scope.ref}>
      <textarea value={text} onChange={(e) => setText(e.target.value)} data-dictation-kind={present ? "prose" : undefined} />
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

describe("R2-M1 words dictated during a submit are placed after React commits the form's own clear or unmount", () => {
  let h: Harness;
  let app: Mounted | null;
  beforeEach(() => {
    h = setupHarness();
    app = null;
  });
  afterEach(() => {
    app?.unmount();
    teardownHarness();
  });

  /** Dictate into `field` and leave the transcription in flight. */
  async function transcribing(field: HostField) {
    field.focus();
    return dictateAndStop(h, field);
  }

  test("a form that clears after its request: the words go into the emptied box, and the text already sent does not come back", async () => {
    const out: { current: Probe | null } = { current: null };
    const request = deferred<void>();
    app = mount(
      <>
        <CommitProbe />
        <ClearingForm request={() => request.promise} out={out} initial="fix the login bug" />
      </>,
    );
    const field = firstField(app.root);
    const t = await transcribing(field);
    const sent = out.current!.send(); // the user presses Send: the request is in flight
    t.resolve(said("and add a test"));
    await flush();
    expect(field.value).toBe("fix the login bug"); // held while the request runs
    request.resolve(); // the answer arrives: the clear is queued, not committed
    await sent;
    await afterSubmit();
    expect(field.value).toBe("and add a test");
    expect(out.current!.text()).toBe("and add a test");
    expect(copies()).toEqual([]);
  });

  test("a form that closes through its parent: the words end behind Copy, none is typed into the form that is closing", async () => {
    const out: { current: Probe | null } = { current: null };
    const request = deferred<void>();
    app = mount(
      <>
        <CommitProbe />
        <ClosingForm request={() => request.promise} out={out} initial="rename it" />
      </>,
    );
    const field = firstField(app.root);
    const t = await transcribing(field);
    const sent = out.current!.send();
    t.resolve(said("late words"));
    await flush();
    request.resolve();
    await sent;
    await afterSubmit();
    expect(field.isConnected).toBe(false); // the unmount committed
    expect(field.value).toBe("rename it"); // nothing was typed into the closing form
    expect(copies()).toEqual(["late words"]);
    expect(notices().map((n) => n.text)).toEqual(["The field was closed before the text arrived."]);
  });

  describe("the DiffDialog shape (R4-M1): the sink lives only while the compose box is on screen", () => {
    const closedNotice = "The field was closed before the text arrived.";
    const cancelledNotice = "Dictation was cancelled because the field was closed.";

    function mountDiff(request: () => Promise<void>) {
      const out: { current: (Probe & { selected(): boolean; deselect(): void }) | null } = { current: null };
      app = mount(
        <>
          <CommitProbe />
          <DiffShape request={request} out={out} sinkId="diff-sink" />
        </>,
      );
      return out;
    }

    test("a transcript held until Send finishes: the message already sent does not come back, the words end behind Copy and no draft is made", async () => {
      const request = deferred<void>();
      const out = mountDiff(() => request.promise);
      const field = firstField(app!.root);
      field.focus();
      const t = await dictateAndStop(h, field, { sinkId: "diff-sink" });
      const sent = out.current!.send();
      t.resolve(said("one more thing"));
      await flush();
      request.resolve();
      await sent;
      await afterSubmit();
      expect(out.current!.selected()).toBe(false);
      expect(out.current!.text()).toBe(""); // not a hidden draft
      expect(copies()).toEqual(["one more thing"]);
      expect(notices().map((n) => n.text)).toEqual([closedNotice]);
    });

    test("a transcription still running when Send finishes: the controller's watch cancels it with the notice, nothing is placed", async () => {
      const request = deferred<void>();
      const out = mountDiff(() => request.promise);
      const field = firstField(app!.root);
      field.focus();
      const t = await dictateAndStop(h, field, { sinkId: "diff-sink" });
      const sent = out.current!.send();
      request.resolve();
      await sent;
      await afterSubmit();
      expect(out.current!.selected()).toBe(false);
      await h.clock.advance(1500); // the field is gone and has no sink: the session is over
      t.resolve(said("late words")); // a late answer is dropped
      await afterSubmit();
      expect(out.current!.text()).toBe("");
      expect(notices().map((n) => n.text)).toEqual([cancelledNotice]);
      expect(copies()).toEqual([]);
    });

    test("a recording still running when Send finishes is cancelled with the notice, nothing is placed", async () => {
      const request = deferred<void>();
      const out = mountDiff(() => request.promise);
      const field = firstField(app!.root);
      field.focus();
      await startRecording(h, field, { sinkId: "diff-sink" });
      const sent = out.current!.send();
      request.resolve();
      await sent;
      await afterSubmit();
      await h.clock.advance(1500); // the controller's own watch of its field
      expect(out.current!.text()).toBe("");
      expect(copies()).toEqual([]);
      expect(notices().map((n) => n.text)).toEqual([cancelledNotice]);
      expect(h.transcribes.length).toBe(0); // no request for words that have nowhere to go
    });

    test("the send fails and the box stays: the words join the text it still holds", async () => {
      const request = deferred<void>();
      const out = mountDiff(() => request.promise);
      const field = firstField(app!.root);
      field.focus();
      const t = await dictateAndStop(h, field, { sinkId: "diff-sink" });
      const sent = out.current!.send().catch(() => undefined);
      t.resolve(said("and this"));
      await flush();
      request.reject(new Error("503"));
      await sent;
      await until(() => field.value === "my message and this", "the words joined the text");
      expect(out.current!.text()).toBe("my message and this");
      expect(copies()).toEqual([]);
    });

    test("the user deselects the last line while a transcript is on its way: a notice, and the words are not left in a draft nobody sees", async () => {
      const out = mountDiff(async () => undefined);
      const field = firstField(app!.root);
      field.focus();
      const t = await dictateAndStop(h, field, { sinkId: "diff-sink" });
      out.current!.deselect();
      await afterSubmit();
      expect(out.current!.selected()).toBe(false);
      await h.clock.advance(1500);
      t.resolve(said("words"));
      await afterSubmit();
      expect(out.current!.text()).toBe("my message"); // untouched
      expect(notices().map((n) => n.text)).toEqual([cancelledNotice]);
    });

    test("the box on screen with no submit in flight still takes the words through the sink when its field is momentarily gone", async () => {
      // the positive control: the sink is registered while the box is mounted
      const out = mountDiff(async () => undefined);
      const field = firstField(app!.root);
      field.focus();
      const t = await dictateAndStop(h, field, { sinkId: "diff-sink" });
      t.resolve(said("fine"));
      await until(() => field.value === "my message fine", "the words went into the box");
      expect(out.current!.text()).toBe("my message fine");
      expect(copies()).toEqual([]);
    });
  });

  test("the SavedPrompts shape (Save does setForm(null)): the form stays closed, the words are offered behind Copy", async () => {
    const out: { current: { form(): unknown; send(): Promise<void> } | null } = { current: null };
    const request = deferred<void>();
    app = mount(
      <>
        <CommitProbe />
        <SavedPromptShape request={() => request.promise} out={out} />
      </>,
    );
    const field = firstField(app.root);
    const t = await transcribing(field);
    const sent = out.current!.send();
    t.resolve(said("and a second step"));
    await flush();
    request.resolve();
    await sent;
    await afterSubmit();
    expect(out.current!.form()).toBeNull(); // not reopened as a new prompt
    expect(copies()).toEqual(["and a second step"]);
  });

  test("a form that fades out (AdvanceForm): the field stays on the page but no longer takes dictation, so the words end behind Copy", async () => {
    const out: { current: Probe | null } = { current: null };
    const request = deferred<void>();
    app = mount(
      <>
        <CommitProbe />
        <FadingForm request={() => request.promise} out={out} initial="purpose" />
      </>,
    );
    const field = firstField(app.root);
    const t = await transcribing(field);
    const sent = out.current!.send();
    t.resolve(said("late words"));
    await flush();
    request.resolve();
    await sent;
    await afterSubmit();
    expect(field.isConnected).toBe(true); // still on the page during the fade
    expect(field.value).toBe("purpose");
    expect(copies()).toEqual(["late words"]);
  });

  test("a submit that changes no state: the words still arrive, once React has had its commit", async () => {
    const out: { current: Probe | null } = { current: null };
    const request = deferred<void>();
    app = mount(
      <>
        <CommitProbe />
        <QuietForm request={() => request.promise} out={out} initial="typed" />
      </>,
    );
    const field = firstField(app.root);
    const t = await transcribing(field);
    const sent = out.current!.send();
    t.resolve(said("and more"));
    await flush();
    expect(field.value).toBe("typed");
    request.resolve();
    await sent;
    await until(() => field.value === "typed and more", "the words joined the text");
    expect(out.current!.text()).toBe("typed and more");
    expect(notices()).toEqual([]);
  });

  test("a submit that fails keeps what the user typed, and the words join it", async () => {
    const out: { current: Probe | null } = { current: null };
    const request = deferred<void>();
    app = mount(
      <>
        <CommitProbe />
        <ClearingForm request={() => request.promise} out={out} initial="keep me" />
      </>,
    );
    const field = firstField(app.root);
    const t = await transcribing(field);
    const sent = out.current!.send().catch(() => undefined);
    t.resolve(said("and this"));
    await flush();
    request.reject(new Error("503")); // the request failed: the clear never runs
    await sent;
    await until(() => field.value === "keep me and this", "the words joined the text");
    expect(out.current!.text()).toBe("keep me and this");
  });

  test("the words are held for the whole commit wait and no longer: nothing waits when nothing was dictated", async () => {
    const out: { current: Probe | null } = { current: null };
    app = mount(
      <>
        <CommitProbe />
        <ClearingForm request={async () => undefined} out={out} initial="x" />
      </>,
    );
    const sent = out.current!.send();
    await sent; // run()'s own promise: no commit wait is added for the caller
    expect(out.current!.text()).toBe("x"); // the clear is queued, not committed: the caller was not made to wait for React
    await until(() => out.current!.text() === "", "the clear committed");
  });
});

describe("the commit probe", () => {
  let app: Mounted | null;
  beforeEach(() => {
    app = null;
  });
  afterEach(() => {
    app?.unmount();
  });

  test("with no probe mounted a tracked submit settles with its promise, as it did before (a window without the provider)", async () => {
    const p = Promise.resolve(7);
    expect(trackSubmit([], () => p)).toBe(p); // the caller gets run()'s own promise, unchanged
    await afterNextCommit(); // resolves at once
  });

  test("a wait ends only once the form's own queued update has been committed (the update made in the same task, before the wait)", async () => {
    const out: { set?: (n: number) => void } = {};
    function Counter(): React.ReactElement {
      const [n, setN] = React.useState(0);
      out.set = setN;
      return <div data-n={n} />;
    }
    app = mount(
      <>
        <CommitProbe />
        <Counter />
      </>,
    );
    const shown = (): unknown => (app!.root.children.find((c) => c instanceof HostNode && c.type === "div") as HostNode).props["data-n"];
    expect(shown()).toBe(0);
    out.set!(1); // the form's `setX("")`: queued, rendered by a later scheduler task
    const waited = afterNextCommit(); // the settle of its submit, in the same task
    expect(shown()).toBe(0); // not committed yet
    await waited;
    expect(shown()).toBe(1); // committed by the time the wait ends
  });

  test("a wait ends when the probe unmounts: no promise is left pending behind a form that closed with the whole window", async () => {
    app = mount(<CommitProbe />);
    const waited = afterNextCommit();
    app.unmount();
    app = null;
    const outcome = await Promise.race([waited.then(() => "resolved"), new Promise<string>((r) => setTimeout(() => r("stuck"), 500))]);
    expect(outcome).toBe("resolved");
  });

  test("a probe that never commits does not hold the words for ever: the wait is capped", async () => {
    const off = registerCommitProbe({ wait: () => new Promise<void>(() => undefined) }, { capMs: 30 });
    try {
      const started = Date.now();
      await afterNextCommit();
      expect(Date.now() - started).toBeGreaterThanOrEqual(20);
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      off();
    }
  });

  test("dictatedFieldsIn reads the fields of the container it is given", () => {
    app = mount(<div><textarea value="" onChange={() => undefined} data-dictation-kind="prose" /></div>);
    expect(dictatedFieldsIn(app.root as unknown as ParentNode).length).toBe(1);
  });
});
