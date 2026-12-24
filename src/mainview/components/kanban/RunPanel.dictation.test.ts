// The pure dictation rules RunPanel exports (docs/plans/agetor-whisper.md §7.4).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { registerTaskSink, trackDraftWrite, type TaskSink } from "../../lib/dictation/controller.ts";
import { normalizeDraft } from "../../lib/draft.ts";
import {
  FakeField,
  asEl,
  deferred,
  dictateAndStop,
  flush,
  said,
  setupHarness,
  taskOf,
  teardownHarness,
  type Harness,
} from "../../dictation-harness.ts";
import {
  adoptDictatedDraft,
  autosaveVerdict,
  draftWriteStillCurrent,
  joinDictatedText,
  reseedDraftBaseline,
  runPanelProjectWords,
  type DraftBaselineRefs,
  trackComposerSubmit,
  worktreeBranchSlug,
} from "./RunPanel.tsx";

describe("worktreeBranchSlug", () => {
  test("drops the agetor/<short-id>- prefix and keeps the slug", () => {
    expect(worktreeBranchSlug("agetor/1a2b3c4d-fix-login")).toBe("fix-login");
  });
  test("leaves any other branch alone", () => {
    expect(worktreeBranchSlug("feature/foo")).toBe("feature/foo");
    expect(worktreeBranchSlug(null)).toBeNull();
  });
});

describe("runPanelProjectWords", () => {
  test("primes with the repo folder, the branch slug and the base branch", () => {
    expect(
      runPanelProjectWords({ workdir: "/x/proj", branch: "agetor/1a2b3c4d-fix-login", baseBranch: "main" }, []),
    ).toEqual(["proj", "fix-login", "main"]);
  });
});

describe("joinDictatedText", () => {
  test("matches the server's drafts.append join", () => {
    expect(joinDictatedText("", "hi")).toBe("hi");
    expect(joinDictatedText("  ", "hi")).toBe("hi");
    expect(joinDictatedText("a", "hi")).toBe("a\n\nhi");
  });
});

// ---------------------------------------------------------------------------------------------
// R-S5: the run panel opened a task while a transcript was being appended to its draft.
// ---------------------------------------------------------------------------------------------

describe("adoptDictatedDraft (R-S5)", () => {
  const server = (text: string) => ({ text, references: [] });

  test("an untouched composer takes the server's draft", () => {
    expect(adoptDictatedDraft(true, "stale", "words", server("stale\n\nwords"))).toEqual({
      kind: "server",
      draft: server("stale\n\nwords"),
    });
  });

  test("an edited composer gets the transcript added", () => {
    expect(adoptDictatedDraft(false, "my edit", "words", server("old\n\nwords"))).toEqual({
      kind: "local",
      text: "my edit\n\nwords",
    });
  });

  test("a short transcript the draft already contains somewhere else is still added", () => {
    // `includes("yes")` is true for "say yes to the plan"; the dictated "yes" is not in it as the last paragraph.
    expect(adoptDictatedDraft(false, "say yes to the plan", "yes", server("say yes to the plan\n\nyes"))).toEqual({
      kind: "local",
      text: "say yes to the plan\n\nyes",
    });
  });

  test("a draft whose last word equals the transcript is not mistaken for it", () => {
    expect(adoptDictatedDraft(false, "I said ok", "ok", server("I said ok\n\nok"))).toEqual({
      kind: "local",
      text: "I said ok\n\nok",
    });
  });

  test("a draft that already ends with the transcript (the sink appended it, or the fresh read had it) is left alone", () => {
    expect(adoptDictatedDraft(false, "fix it\n\nand add a test", "and add a test", server("fix it\n\nand add a test"))).toEqual({
      kind: "local",
      text: "fix it\n\nand add a test",
    });
    expect(adoptDictatedDraft(false, "and add a test", "and add a test", server("and add a test"))).toEqual({
      kind: "local",
      text: "and add a test",
    });
    // trailing whitespace the user left after the words does not hide them
    expect(adoptDictatedDraft(false, "fix it\n\nand add a test\n", "and add a test", server(""))).toEqual({
      kind: "local",
      text: "fix it\n\nand add a test\n",
    });
  });

  test("an empty transcript changes nothing", () => {
    expect(adoptDictatedDraft(false, "keep", "  ", server("keep"))).toEqual({ kind: "local", text: "keep" });
  });
});

describe("autosaveVerdict (R-S5)", () => {
  const b = normalizeDraft("B draft", []);

  test("the pass that runs in the render of a task switch only sees the old task's input: it is not an edit", () => {
    // Switching A -> B: the seed effect has set B's baseline, but `input` is still A's text for this render.
    expect(autosaveVerdict({ passTaskId: "A", taskId: "B", next: normalizeDraft("A's text", []), lastSaved: b })).toBe("seeding");
  });

  test("the first pass after mount is a seeding pass too", () => {
    expect(autosaveVerdict({ passTaskId: null, taskId: "B", next: normalizeDraft("", []), lastSaved: b })).toBe("seeding");
  });

  test("a pass for the same task with the baseline's own text is unchanged", () => {
    expect(autosaveVerdict({ passTaskId: "B", taskId: "B", next: normalizeDraft("B draft", []), lastSaved: b })).toBe("unchanged");
  });

  test("a pass for the same task with different text is an edit (typing, dictating)", () => {
    expect(autosaveVerdict({ passTaskId: "B", taskId: "B", next: normalizeDraft("B draft!", []), lastSaved: b })).toBe("edited");
  });
});

describe("draftWriteStillCurrent (R-S5)", () => {
  test("a write for the task on screen, not superseded, may advance the baseline", () => {
    expect(draftWriteStillCurrent({ writeTaskId: "A", currentTaskId: "A", gen: 3, currentGen: 3 })).toBe(true);
  });

  test("the outgoing task's flush that lands after the switch must not move the new task's baseline", () => {
    expect(draftWriteStillCurrent({ writeTaskId: "A", currentTaskId: "B", gen: 3, currentGen: 3 })).toBe(false);
  });

  test("a superseded write of the same task does not move it either", () => {
    expect(draftWriteStillCurrent({ writeTaskId: "A", currentTaskId: "A", gen: 2, currentGen: 3 })).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// R-M2 / R-S21: a transcript that lands while a message is being sent or saved.
// The composer model below mirrors `send()`: it runs inside `trackComposerSubmit`, the send is held
// open, the clear follows and the draft DELETE is registered through `clears`.
// ---------------------------------------------------------------------------------------------

describe("a transcript that lands during a send or a save (R-M2)", () => {
  let h: Harness;
  beforeEach(() => {
    h = setupHarness();
  });
  afterEach(() => {
    teardownHarness();
  });

  /** The server's copy of the draft, with the two writes the panel and the controller make to it. */
  function serverDraft(initial: string) {
    const store = { text: initial, log: [] as string[] };
    return {
      store,
      clear: () => {
        store.log.push("DELETE");
        store.text = "";
        return Promise.resolve();
      },
      append: (id: string, text: string) => {
        store.log.push(`append:${id}`);
        store.text = joinDictatedText(store.text, text);
        return Promise.resolve({ ...taskOf({ id }), draft: { text: store.text, references: [] } });
      },
    };
  }

  function box(initial: string): FakeField {
    const f = new FakeField(initial);
    f.focus();
    return f;
  }

  test("scenario A: Enter pressed while a dictation is transcribing: the old text is sent, the new words are in the emptied box", async () => {
    const field = box("fix the login bug");
    const sink: TaskSink = { append: () => undefined, adopt: () => undefined };
    registerTaskSink("t1", sink); // the run panel shows the task
    const transcribing = await dictateAndStop(h, field, { taskId: "t1" });

    // Enter: send() captured "fix the login bug"; the server takes a moment.
    const answer = deferred();
    const remove = deferred();
    const submit = trackComposerSubmit("t1", asEl(field), async (clears) => {
      await answer.promise; // api.sendRunInput
      field.value = ""; // setInput("")
      clears.push(remove.promise); // clearDraftTracked(sentTaskId)
    });

    transcribing.resolve(said("and add a test")); // the words arrive while the send is pending
    await flush();
    answer.resolve();
    await flush();
    remove.resolve();
    await submit;
    await flush();

    expect(field.value).toBe("and add a test");
  });

  test("scenario B: the user switches task while the send is pending: the words reach the old task's draft after its DELETE", async () => {
    const server = serverDraft("fix the login bug");
    h.appendImpl.current = server.append;
    const field = box("fix the login bug");
    const off = registerTaskSink("t1", { append: () => undefined, adopt: () => undefined });
    const transcribing = await dictateAndStop(h, field, { taskId: "t1", taskTitle: () => "Fix login" });

    const answer = deferred();
    const submit = trackComposerSubmit("t1", asEl(field), async (clears) => {
      await answer.promise;
      clears.push(server.clear());
    });
    off(); // the panel moves to another task
    transcribing.resolve(said("and add a test"));
    await flush();
    answer.resolve();
    await submit;
    await flush();

    expect(server.store.log).toEqual(["DELETE", "append:t1"]);
    expect(server.store.text).toBe("and add a test");
  });

  test("the draft DELETE is still in flight when the words arrive: the append waits for it (R-S21)", async () => {
    const server = serverDraft("fix the login bug");
    h.appendImpl.current = server.append;
    const field = box("fix the login bug");
    const off = registerTaskSink("t1", { append: () => undefined, adopt: () => undefined });
    const transcribing = await dictateAndStop(h, field, { taskId: "t1" });
    off();

    const remove = deferred();
    const submit = trackComposerSubmit("t1", asEl(field), async (clears) => {
      clears.push(remove.promise.then(server.clear)); // the send answered at once; the DELETE is held
    });
    transcribing.resolve(said("and add a test"));
    await flush();
    expect(h.appends).toEqual([]); // held: a DELETE that lands after the append would erase it
    remove.resolve();
    await submit;
    await flush();

    expect(server.store.log).toEqual(["DELETE", "append:t1"]);
    expect(server.store.text).toBe("and add a test");
  });

  test("a save for later is the same: the words land after the clear", async () => {
    const field = box("jot this down");
    registerTaskSink("t1", { append: () => undefined, adopt: () => undefined });
    const transcribing = await dictateAndStop(h, field, { taskId: "t1" });
    const stored = deferred();
    const submit = trackComposerSubmit("t1", asEl(field), async (clears) => {
      await stored.promise; // api.addBacklogItem
      field.value = "";
      clears.push(Promise.resolve());
    });
    transcribing.resolve(said("and this too"));
    await flush();
    stored.resolve();
    await submit;
    await flush();
    expect(field.value).toBe("and this too");
  });

  test("a failed send keeps the text and the dictated words", async () => {
    const field = box("fix the login bug");
    registerTaskSink("t1", { append: () => undefined, adopt: () => undefined });
    const transcribing = await dictateAndStop(h, field, { taskId: "t1" });
    const answer = deferred();
    const submit = trackComposerSubmit("t1", asEl(field), async () => {
      await answer.promise; // send() catches the failure and shows a hint: nothing is cleared
    });
    transcribing.resolve(said("and add a test"));
    await flush();
    answer.resolve();
    await submit;
    await flush();
    expect(field.value).toBe("fix the login bug and add a test");
  });

  test("a send that rejects still releases the words (the wait never outlives the submit)", async () => {
    const field = box("fix the login bug");
    registerTaskSink("t1", { append: () => undefined, adopt: () => undefined });
    const transcribing = await dictateAndStop(h, field, { taskId: "t1" });
    const answer = deferred();
    const submit = trackComposerSubmit("t1", asEl(field), async () => {
      await answer.promise;
      throw new Error("boom");
    });
    transcribing.resolve(said("and add a test"));
    await flush();
    answer.reject(new Error("boom"));
    await submit.catch(() => undefined);
    await flush();
    expect(field.value).toBe("fix the login bug and add a test");
  });

  test("a send with nothing dictated clears at once and starts no timer", async () => {
    const field = box("fix the login bug");
    registerTaskSink("t1", { append: () => undefined, adopt: () => undefined });
    const answer = deferred();
    const submit = trackComposerSubmit("t1", asEl(field), async (clears) => {
      await answer.promise;
      field.value = "";
      clears.push(Promise.resolve());
    });
    answer.resolve();
    await submit;
    expect(field.value).toBe("");
    expect(h.clock.timers.length).toBe(0);
  });

  test("a write for another task does not hold the words", async () => {
    const field = box("x");
    registerTaskSink("t1", { append: () => undefined, adopt: () => undefined });
    trackDraftWrite("t2", new Promise(() => undefined));
    const transcribing = await dictateAndStop(h, field, { taskId: "t1" });
    transcribing.resolve(said("now"));
    await flush();
    expect(field.value).toBe("x now");
  });

  test("the task is opened while the append is in flight: nothing dictated is lost, with a short transcript too", async () => {
    // The composer is "edited" (the user typed), the server's draft already has the words, and the
    // transcript is a word the composer's text also contains: the old `includes` check dropped it.
    let input = "say yes to the plan";
    const append = deferred<unknown>();
    h.appendImpl.current = () => append.promise;
    const field = box("");
    const off = registerTaskSink("t1", { append: () => undefined, adopt: () => undefined });
    const transcribing = await dictateAndStop(h, field, { taskId: "t1" });
    off(); // the panel is on another task when the words arrive
    transcribing.resolve(said("yes"));
    await flush();
    expect(h.appends).toEqual([{ taskId: "t1", text: "yes" }]);
    registerTaskSink("t1", {
      append: () => undefined,
      adopt: (fresh, text) => {
        const out = adoptDictatedDraft(false, input, text, fresh.draft ?? null);
        input = out.kind === "server" ? (out.draft?.text ?? "") : out.text;
      },
    });
    append.resolve({ ...taskOf(), draft: { text: "say yes to the plan\n\nyes", references: [] } });
    await flush();
    expect(input).toBe("say yes to the plan\n\nyes");
  });
});

// ---------------------------------------------------------------------------------------------
// R2-S10: A -> B -> A while A's draft save is in flight.
// `panel()` is RunPanel's draft machinery over plain refs: the seed effect's refs half
// (`reseedDraftBaseline`), the write path's currency check (`draftWriteStillCurrent`) and the autosave
// pass's verdict (`autosaveVerdict`) are the component's own functions; `writeDraft`'s `++gen` and its
// `.then` (the same `if (draftWriteStillCurrent(...)) baseline = next`, pinned in source by
// dictation-fields.test.ts) and the held PUT are modeled here.
// ---------------------------------------------------------------------------------------------

describe("a draft save that is still in flight when the panel comes back to its task (R2-S10)", () => {
  const draft = (text: string) => normalizeDraft(text, []);

  /** `writeDraft`'s `.then`, as RunPanel.tsx writes it. */
  const settleDraftWrite = (a: { refs: DraftBaselineRefs; writeTaskId: string; gen: number; next: ReturnType<typeof normalizeDraft> }): void => {
    if (draftWriteStillCurrent({ writeTaskId: a.writeTaskId, currentTaskId: a.refs.taskId.current, gen: a.gen, currentGen: a.refs.gen.current })) {
      a.refs.lastSaved.current = a.next;
    }
  };

  function panel() {
    const refs: DraftBaselineRefs = {
      taskId: { current: "A" },
      seededTaskId: { current: null },
      lastSaved: { current: null },
      input: { current: "" },
      sendRefs: { current: [] },
      replies: { current: [] },
      inserted: { current: false },
      gen: { current: 0 },
      pristine: { current: true },
    };
    const puts: Array<{ taskId: string; text: string | null; draft: ReturnType<typeof draft>; answer: () => Promise<void> }> = [];
    const writeDraft = (taskId: string, next: ReturnType<typeof draft>): void => {
      const gen = ++refs.gen.current;
      const held = deferred();
      puts.push({ taskId, text: next?.text ?? null, draft: next, answer: async () => { held.resolve(); await flush(); } });
      void held.promise.then(() => settleDraftWrite({ refs, writeTaskId: taskId, gen, next }));
    };
    const open = (taskId: string, seeded: ReturnType<typeof draft>): void =>
      reseedDraftBaseline({ nextTaskId: taskId, seeded, refs, writeDraft, cancelTimer: () => undefined });
    /** What the autosave effect would do with the composer as it stands. */
    const verdict = () =>
      autosaveVerdict({ passTaskId: refs.taskId.current, taskId: refs.taskId.current, next: draft(refs.input.current), lastSaved: refs.lastSaved.current });
    return { refs, puts, open, verdict, type: (text: string) => void (refs.input.current = text) };
  }

  test("A -> B -> A with the flush of A unanswered: the answer does not move A's new baseline, so the empty composer is not an edit", async () => {
    const p = panel();
    p.open("A", null); // A has no saved draft
    p.type("hello"); // typed, not autosaved yet
    p.open("B", null); // the switch flushes A's text
    expect(p.puts.map((w) => [w.taskId, w.text])).toEqual([["A", "hello"]]);
    p.open("A", null); // back before the PUT answered: the poll still shows no draft
    expect(p.refs.input.current).toBe("");
    await p.puts[0]!.answer();
    // The composer shows nothing and the baseline says nothing was saved: unchanged. If the answer had moved the
    // baseline to "hello", the next autosave pass would see an empty composer as an edit and delete A's draft.
    expect(p.refs.lastSaved.current).toBeNull();
    expect(p.verdict()).toBe("unchanged");
  });

  test("the same trip with an older saved draft: the answer does not replace the reseeded baseline", async () => {
    const p = panel();
    p.open("A", draft("old"));
    p.type("old and new");
    p.open("B", null);
    p.open("A", draft("old")); // the stale poll
    await p.puts[0]!.answer();
    expect(p.refs.lastSaved.current).toEqual(draft("old"));
    expect(p.refs.input.current).toBe("old");
    expect(p.verdict()).toBe("unchanged");
  });

  test("a save for the task still on screen, with no switch, still moves the baseline (what worked before)", async () => {
    const p = panel();
    p.open("A", null);
    p.refs.gen.current++; // an autosave's write
    const gen = p.refs.gen.current;
    settleDraftWrite({ refs: p.refs, writeTaskId: "A", gen, next: draft("typed") });
    expect(p.refs.lastSaved.current).toEqual(draft("typed"));
  });

  test("the flush of the task just left does not move the new task's baseline (R-S5, still)", async () => {
    const p = panel();
    p.open("A", null);
    p.type("hello");
    p.open("B", draft("B draft"));
    await p.puts[0]!.answer();
    expect(p.refs.lastSaved.current).toEqual(draft("B draft"));
  });

  test("a reseed runs the flush with the OUTGOING task's text and id, and an untouched composer flushes nothing", () => {
    const p = panel();
    p.open("A", draft("saved"));
    p.open("B", null);
    expect(p.puts).toEqual([]);
    p.type("B text");
    p.open("A", draft("saved"));
    expect(p.puts.map((w) => [w.taskId, w.text])).toEqual([["B", "B text"]]);
  });

  test("the seed that runs twice for one task (StrictMode's setup, cleanup, setup) changes nothing visible", () => {
    const p = panel();
    p.open("A", draft("saved"));
    p.open("A", draft("saved"));
    expect(p.puts).toEqual([]);
    expect(p.refs.lastSaved.current).toEqual(draft("saved"));
    expect(p.refs.pristine.current).toBe(true);
  });

  test("`inserted` goes with the outgoing task's draft and is taken from the incoming one's", () => {
    const { refs, puts, open } = panel();
    open("A", null);
    refs.input.current = "> quoted";
    refs.inserted.current = true;
    open("B", normalizeDraft("typed", []));
    expect(puts.map((p) => p.taskId)).toEqual(["A"]);
    expect(refs.inserted.current).toBe(false);
    open("A", normalizeDraft("> quoted", [], true));
    expect(refs.inserted.current).toBe(true);
  });

  test("the replies waiting above the box are part of the draft: flushed with the outgoing task, seeded with the next one", () => {
    const { refs, open, puts } = panel();
    const reply = { id: "r1", quote: "the index is missing", text: "make it stop" };
    open("A", null);
    refs.replies.current = [reply];
    open("B", null);
    expect(puts.map((p) => [p.taskId, p.draft])).toEqual([["A", normalizeDraft("", [], false, [reply])]]);
    expect(refs.replies.current).toEqual([]);
    open("A", { text: "", references: [], replies: [reply] });
    expect(refs.replies.current).toEqual([reply]);
  });
});
