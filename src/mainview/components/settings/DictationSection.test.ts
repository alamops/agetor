// Settings → Dictation (docs/plans/agetor-whisper.md §4 T9, §10 Wave 1 rules): the words
// box shows what the core will store, the language list hides what the light model does
// not have, and the section reads the store. Pure helpers plus static markup; no DOM here.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
// @ts-expect-error react-reconciler ships no types here (@types/react-reconciler is not installed)
import createReconciler from "react-reconciler";
// @ts-expect-error see above
import { DefaultEventPriority, NoEventPriority } from "react-reconciler/constants.js";
import {
  DICTATION_LANGUAGES,
  DICTATION_MAX_WORDS,
  DICTATION_MAX_WORD_LENGTH,
  DICTATION_SMALL_UNSUPPORTED_LANGUAGES,
  normalizeDictationSettings,
  type DictationStatus,
} from "../../../shared/dictation.ts";
import {
  __resetDictationStoreForTests,
  __setDictationApiForTests,
  applyDictationModelEvent,
  refreshStatus,
  type DictationApi,
} from "../../lib/dictation/store.ts";
import {
  DictationSection,
  languageItems,
  shownLanguage,
  wordsFromText,
  wordsToText,
} from "./DictationSection.tsx";

describe("wordsToText and wordsFromText", () => {
  test("one word or phrase per line, and back", () => {
    expect(wordsToText(["Kubernetes", "Paulo Henrique"])).toBe("Kubernetes\nPaulo Henrique");
    expect(wordsToText([])).toBe("");
    expect(wordsFromText("Kubernetes\nPaulo Henrique")).toEqual(["Kubernetes", "Paulo Henrique"]);
    expect(wordsFromText("")).toEqual([]);
  });

  test("what the box shows after a commit is exactly what the core stores", () => {
    const typed = "  Kubernetes  \r\n\r\nkubernetes\n\tPaulo   Henrique\u0007\nAgetor\nAGETOR\n   \n" + "x".repeat(80);
    const shown = wordsFromText(typed);
    expect(shown).toEqual(normalizeDictationSettings({ words: typed.split(/\r?\n/) }).words);
    expect(shown).toEqual(["Kubernetes", "Paulo Henrique", "Agetor", "x".repeat(DICTATION_MAX_WORD_LENGTH)]);
  });

  test("blank lines, repeats (any case) and surrounding space are dropped; the first spelling stays", () => {
    expect(wordsFromText("\n\n  \nGit\ngit\nGIT\n")).toEqual(["Git"]);
  });

  test("runs of space and tabs collapse inside a phrase", () => {
    expect(wordsFromText("pull \t  request")).toEqual(["pull request"]);
  });

  test("a long entry is cut at the stored length without splitting a character", () => {
    const emoji = "😀".repeat(DICTATION_MAX_WORD_LENGTH + 5);
    const [word] = wordsFromText(emoji);
    expect(Array.from(word!).length).toBe(DICTATION_MAX_WORD_LENGTH);
    expect(wordsFromText("é".repeat(70))[0]!.length).toBe(DICTATION_MAX_WORD_LENGTH);
  });

  test("at most the stored number of entries", () => {
    const many = Array.from({ length: DICTATION_MAX_WORDS + 20 }, (_, i) => `word${i}`).join("\n");
    const words = wordsFromText(many);
    expect(words.length).toBe(DICTATION_MAX_WORDS);
    expect(words.at(-1)).toBe(`word${DICTATION_MAX_WORDS - 1}`);
  });

  test("committing twice changes nothing: the text of a normalized list normalizes to itself", () => {
    const once = wordsFromText("b\n\na\nB\nlong phrase  here");
    expect(wordsFromText(wordsToText(once))).toEqual(once);
  });

  test("a lone surrogate is made well-formed rather than kept as a broken character", () => {
    const [word] = wordsFromText("ab\ud83dcd");
    expect(word).toBe("ab�cd");
  });
});

describe("languageItems", () => {
  test("auto first, labelled as the per-recording detection, and every Whisper language after it", () => {
    const items = languageItems("turbo");
    expect(items[0]).toEqual({ value: "auto", label: "Detect the language each time", searchText: "auto" });
    expect(items.length).toBe(DICTATION_LANGUAGES.length);
    expect(items.map((i) => i.value)).toEqual(DICTATION_LANGUAGES.map((l) => l.code));
  });

  test("each row is findable by its code as well as its name", () => {
    for (const item of languageItems("turbo")) expect(item.searchText).toBe(item.value);
    const pt = languageItems("turbo").find((i) => i.value === "pt")!;
    expect(pt.label).toBe(DICTATION_LANGUAGES.find((l) => l.code === "pt")!.label);
  });

  test("the light model has no Cantonese, so the list leaves it out; the big one keeps it", () => {
    expect(DICTATION_SMALL_UNSUPPORTED_LANGUAGES).toContain("yue");
    expect(languageItems("small").some((i) => i.value === "yue")).toBe(false);
    expect(languageItems("turbo").some((i) => i.value === "yue")).toBe(true);
    expect(languageItems("small").length).toBe(DICTATION_LANGUAGES.length - DICTATION_SMALL_UNSUPPORTED_LANGUAGES.length);
  });

  test("nothing but the unsupported codes is hidden for the light model", () => {
    const hidden = DICTATION_LANGUAGES.map((l) => l.code).filter((c) => !languageItems("small").some((i) => i.value === c));
    expect(hidden).toEqual([...DICTATION_SMALL_UNSUPPORTED_LANGUAGES]);
  });
});

describe("shownLanguage", () => {
  test("shows what is stored", () => {
    expect(shownLanguage({ model: "turbo", language: "pt" })).toBe("pt");
    expect(shownLanguage({ model: "turbo", language: "yue" })).toBe("yue");
    expect(shownLanguage({ model: "small", language: "auto" })).toBe("auto");
    expect(shownLanguage({ model: "small", language: "de" })).toBe("de");
  });

  test("a fixed language the light model lacks reads as automatic, as the core treats it", () => {
    expect(shownLanguage({ model: "small", language: "yue" })).toBe("auto");
  });
});

describe("the section, from the store", () => {
  const h = renderToStaticMarkup;

  function status(over: Partial<DictationStatus> = {}, settings: Partial<DictationStatus["settings"]> = {}, ready: "turbo" | "small" | "both" | "none" = "turbo"): DictationStatus {
    return {
      helper: "ok",
      settings: { enabled: true, model: "turbo", language: "auto", words: [], ...settings },
      models: [
        { id: "turbo", state: ready === "turbo" || ready === "both" ? "ready" : "absent", receivedBytes: 0 },
        { id: "small", state: ready === "small" || ready === "both" ? "ready" : "absent", receivedBytes: 0 },
      ],
      ...over,
    };
  }

  async function load(st: DictationStatus): Promise<void> {
    __setDictationApiForTests({ getDictation: async () => st } as unknown as DictationApi);
    await refreshStatus();
  }

  const view = () => h(React.createElement(DictationSection));

  beforeEach(() => __resetDictationStoreForTests());
  afterEach(() => {
    __setDictationApiForTests(null);
    __resetDictationStoreForTests();
  });

  test("before the status loads: a loading line, no cards, and the controls are off", () => {
    const html = view();
    expect(html).toContain('data-testid="settings-dictation"');
    expect(html).toContain("Loading…");
    expect(html).not.toContain("dictation-model-turbo");
    expect(html).toMatch(/<button[^>]*id="dictation-enabled"[^>]*disabled=""|<button[^>]*disabled=""[^>]*id="dictation-enabled"/);
  });

  test("a failed load says so with a Try again", async () => {
    __setDictationApiForTests({
      getDictation: async () => {
        throw new Error("down");
      },
    } as unknown as DictationApi);
    await refreshStatus();
    const html = view();
    expect(html).toContain("Couldn&#x27;t load the dictation settings.");
    expect(html).toContain("Try again");
  });

  test("loaded: the switch reflects the setting, the two models are listed, and the words box holds the stored list", async () => {
    await load(status({}, { words: ["Kubernetes", "Paulo Henrique"] }));
    const html = view();
    expect(html).toContain('data-testid="dictation-enabled"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('data-testid="dictation-model-turbo"');
    expect(html).toContain('data-testid="dictation-model-small"');
    expect(html).toContain("Kubernetes\nPaulo Henrique");
    expect(html).toContain("2 of 100 words");
    expect(html).not.toContain("Loading…");
  });

  test("off in Settings: the switch is off", async () => {
    await load(status({}, { enabled: false }));
    expect(view()).toContain('aria-checked="false"');
  });

  test("the words box is a plain textarea: no mic, because speaking into the vocabulary list is not wanted", async () => {
    await load(status());
    const html = view();
    expect(html).toContain('data-testid="dictation-words"');
    expect(html).not.toContain("data-dictation-kind");
    expect(html).not.toContain('data-testid="dictation-mic"');
  });

  test("the chosen model's note says whether it is ready", async () => {
    await load(status({}, {}, "turbo"));
    expect(view()).toContain("Dictation uses Best accuracy.");
    __resetDictationStoreForTests();
    await load(status({}, { model: "small" }, "turbo"));
    expect(view()).toContain("Dictation will use Light. Download it to start dictating.");
  });

  test("a build without the helper says so", async () => {
    await load(status({ helper: "missing" }));
    expect(view()).toContain("Dictation isn&#x27;t included in this build.");
  });

  test("the Cantonese note appears only for a stored yue under the light model", async () => {
    await load(status({}, { model: "small", language: "yue" }, "small"));
    const hidden = view();
    expect(hidden).toContain("doesn&#x27;t have Cantonese");
    expect(hidden).toContain("Switch to Best accuracy to use it");
    __resetDictationStoreForTests();
    await load(status({}, { model: "turbo", language: "yue" }, "turbo"));
    expect(view()).not.toContain("doesn&#x27;t have Cantonese");
  });

  test("a link to the microphone settings is always there", async () => {
    await load(status());
    expect(view()).toContain('data-testid="dictation-settings-open-mic-settings"');
  });
});

// ---------------------------------------------------------------------------
// The expected-words box, typed into and left (R-S16)
// ---------------------------------------------------------------------------
//
// `bun test` has no DOM, so the section is mounted in a bare react-reconciler host that records each element's
// type, props and children; an event is the element's handler prop called the way React calls it.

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


describe("the words box while typing, saving and leaving", () => {
  type Put = Record<string, unknown>;
  const STORED: DictationStatus = {
    helper: "ok",
    settings: { enabled: true, model: "turbo", language: "auto", words: ["Agetor"] },
    models: [
      { id: "turbo", state: "ready", receivedBytes: 0 },
      { id: "small", state: "absent", receivedBytes: 0 },
    ],
  };
  let served: DictationStatus;
  let puts: Put[];
  /** What a PUT does: resolve, reject, or wait for the test to let it go. */
  let putMode: "ok" | "fail" | "hold" | "holdfail";
  /** Whether "Open microphone settings" works. */
  let micMode: "ok" | "fail";
  let release: Array<() => void>;
  let mounted: Mounted;
  const realDocument = Object.getOwnPropertyDescriptor(globalThis, "document");

  const node = (id: string): HostNode => {
    const n = findHost(mounted.root, id);
    expect(n, `no ${id} in the section`).not.toBeNull();
    return n!;
  };
  const box = (): HostNode => node("dictation-words");
  const value = (): string => box().props["value"] as string;
  const type = async (text: string): Promise<void> => {
    (box().props["onFocus"] as () => void)();
    (box().props["onChange"] as (e: unknown) => void)({ target: { value: text } });
    await settle();
  };
  const blur = async (activeAfter = false): Promise<void> => {
    const el = {};
    // On a window blur (Cmd+Tab) the browser fires `blur` on the box while it is still `document.activeElement`.
    Object.defineProperty(globalThis, "document", { value: { activeElement: activeAfter ? el : null }, configurable: true });
    try {
      (box().props["onBlur"] as (e: unknown) => void)({ currentTarget: el, target: el });
    } finally {
      if (realDocument) Object.defineProperty(globalThis, "document", realDocument);
      else delete (globalThis as { document?: unknown }).document;
    }
    await settle();
  };

  beforeEach(async () => {
    __resetDictationStoreForTests();
    served = STORED;
    puts = [];
    putMode = "ok";
    micMode = "ok";
    release = [];
    __setDictationApiForTests({
      getDictation: async () => served,
      openMicrophoneSettings: () => (micMode === "fail" ? Promise.reject(new Error("no System Settings")) : Promise.resolve()),
      putDictationSettings: (patch: Put) => {
        puts.push(patch);
        const apply = (): DictationStatus => {
          served = { ...served, settings: { ...served.settings, ...patch } } as DictationStatus;
          return served;
        };
        if (putMode === "fail") return Promise.reject(new Error("core down"));
        if (putMode === "hold") return new Promise<DictationStatus>((resolve) => release.push(() => resolve(apply())));
        if (putMode === "holdfail") return new Promise<DictationStatus>((_resolve, reject) => release.push(() => reject(new Error("core down"))));
        return Promise.resolve(apply());
      },
    } as unknown as DictationApi);
    await refreshStatus();
    mounted = mountHost(React.createElement(DictationSection));
    await settle();
  });
  afterEach(() => {
    mounted.unmount();
    __setDictationApiForTests(null);
    __resetDictationStoreForTests();
  });

  test("the box starts with the stored words", () => {
    expect(value()).toBe("Agetor");
  });

  test("R-S16: a failed save keeps what was typed, says so, and a later blur sends it again", async () => {
    putMode = "fail";
    await type("Agetor\nKubernetes");
    await blur();
    expect(puts).toEqual([{ words: ["Agetor", "Kubernetes"] }]);
    expect(value()).toBe("Agetor\nKubernetes");
    expect(findHost(mounted.root, "dictation-settings-error")).not.toBeNull();
    // The core is back: leaving the box again stores it.
    putMode = "ok";
    await type("Agetor\nKubernetes");
    await blur();
    expect(puts.at(-1)).toEqual({ words: ["Agetor", "Kubernetes"] });
    expect(served.settings.words).toEqual(["Agetor", "Kubernetes"]);
    expect(value()).toBe("Agetor\nKubernetes");
    expect(findHost(mounted.root, "dictation-settings-error")).toBeNull();
  });

  test("R-S16: the retry button after a failed save sends the typed words without another blur", async () => {
    putMode = "fail";
    await type("Agetor\nKubernetes");
    await blur();
    putMode = "ok";
    (node("dictation-words-retry").props["onClick"] as () => void)();
    await settle();
    expect(served.settings.words).toEqual(["Agetor", "Kubernetes"]);
    expect(value()).toBe("Agetor\nKubernetes");
    expect(findHost(mounted.root, "dictation-words-retry")).toBeNull();
  });

  test("R-S16: a status that arrives from the core while the words are unsaved does not rewrite the box", async () => {
    putMode = "fail";
    await type("Agetor\nKubernetes");
    await blur();
    await refreshStatus();
    await settle();
    expect(value()).toBe("Agetor\nKubernetes");
  });

  test("R-S16: a box nobody typed in follows the core (a change made elsewhere)", async () => {
    served = { ...served, settings: { ...served.settings, words: ["Agetor", "Elsewhere"] } };
    await refreshStatus();
    await settle();
    expect(value()).toBe("Agetor\nElsewhere");
  });

  test("R-S16: while the words are being saved the box and the switch stay enabled, so the next click is not swallowed", async () => {
    putMode = "hold";
    await type("Agetor\nKubernetes");
    await blur();
    expect(puts).toHaveLength(1);
    expect(release).toHaveLength(1);
    expect(box().props["disabled"], "the box is disabled while saving").toBeFalsy();
    expect(node("dictation-enabled").props["disabled"], "the switch is disabled while saving").toBeFalsy();
    release.forEach((r) => r());
    await settle();
    expect(value()).toBe("Agetor\nKubernetes");
  });

  test("R-S16: a click on the switch during the save is sent, after the words, in order", async () => {
    putMode = "hold";
    await type("Agetor\nKubernetes");
    await blur();
    (node("dictation-enabled").props["onClick"] as (e: unknown) => void)({ defaultPrevented: false });
    await settle();
    expect(puts).toEqual([{ words: ["Agetor", "Kubernetes"] }]);
    putMode = "ok";
    release.splice(0).forEach((r) => r());
    await settle();
    await settle();
    expect(puts).toEqual([{ words: ["Agetor", "Kubernetes"] }, { enabled: false }]);
    expect(served.settings).toMatchObject({ enabled: false, words: ["Agetor", "Kubernetes"] });
  });

  test("R-S16: leaving the window (Cmd+Tab) saves the words but does not rewrite the box while it is still the focused field", async () => {
    await type("Agetor\nKubernetes\n\n");
    await blur(true);
    expect(puts).toEqual([{ words: ["Agetor", "Kubernetes"] }]);
    expect(value()).toBe("Agetor\nKubernetes\n\n");
  });

  test("leaving the box for real shows what was stored: blank lines and repeats gone", async () => {
    await type("Agetor\nKubernetes\n\nkubernetes\n");
    await blur();
    expect(value()).toBe("Agetor\nKubernetes");
  });

  test("words that normalize to what is stored send nothing", async () => {
    await type("Agetor\n\n");
    await blur();
    expect(puts).toEqual([]);
    expect(value()).toBe("Agetor");
  });

  test("R2-S13: undoing an edit while its save is running sends the undo (the core must not keep the undone words)", async () => {
    putMode = "hold";
    await type("Agetor\nKubernetes");
    await blur();
    expect(puts).toEqual([{ words: ["Agetor", "Kubernetes"] }]);
    // Back to the stored text while the first save has not answered: it equals what the core STORES, not what it is about to store.
    await type("Agetor");
    await blur();
    putMode = "ok";
    release.splice(0).forEach((r) => r());
    await settle();
    await settle();
    expect(puts).toEqual([{ words: ["Agetor", "Kubernetes"] }, { words: ["Agetor"] }]);
    expect(served.settings.words).toEqual(["Agetor"]);
    expect(value()).toBe("Agetor");
  });

  test("R2-S13: the same text as the save that is running sends nothing more", async () => {
    putMode = "hold";
    await type("Agetor\nKubernetes");
    await blur();
    await type("Agetor\nKubernetes");
    await blur();
    putMode = "ok";
    release.splice(0).forEach((r) => r());
    await settle();
    expect(puts).toEqual([{ words: ["Agetor", "Kubernetes"] }]);
  });

  test("R2-S13: once the save has answered, the stored list is the comparison again (an unchanged box sends nothing)", async () => {
    await type("Agetor\nKubernetes");
    await blur();
    expect(puts).toHaveLength(1);
    await type("Agetor\nKubernetes");
    await blur();
    expect(puts).toHaveLength(1);
  });

  test("R2-S13: a save that failed is not 'in flight': undoing to the stored text sends nothing and the box shows the stored words", async () => {
    putMode = "fail";
    await type("Agetor\nKubernetes");
    await blur();
    await type("Agetor");
    await blur();
    expect(puts).toEqual([{ words: ["Agetor", "Kubernetes"] }]);
    expect(value()).toBe("Agetor");
  });

  // R4-N2: undoing back to the stored words after a failed save is a state with nothing wrong: the error and the retry go.
  test("R4-N2: after a failed words save, undoing to the stored text clears the error and the retry", async () => {
    putMode = "fail";
    await type("Agetor\nKubernetes");
    await blur();
    expect(findHost(mounted.root, "dictation-settings-error")).not.toBeNull();
    expect(findHost(mounted.root, "dictation-words-retry")).not.toBeNull();
    await type("Agetor");
    await blur();
    expect(puts).toHaveLength(1); // nothing to send
    expect(findHost(mounted.root, "dictation-settings-error")).toBeNull();
    expect(findHost(mounted.root, "dictation-words-retry")).toBeNull();
    expect(value()).toBe("Agetor");
  });

  // R4-N2: a blur that finds the same words as a save still running must not say "saved" for it: if that save fails, closing Settings
  // still has to send them.
  test("R4-N2: a second unchanged blur during a save that then fails does not stop closing Settings from sending the words", async () => {
    putMode = "holdfail";
    await type("Agetor\nKubernetes");
    await blur();
    await type("Agetor\nKubernetes");
    await blur(); // the same words as the save in flight: nothing to send now
    expect(puts).toEqual([{ words: ["Agetor", "Kubernetes"] }]);
    release.splice(0).forEach((r) => r()); // the save fails
    await settle();
    await settle();
    expect(findHost(mounted.root, "dictation-settings-error")).not.toBeNull();
    putMode = "ok";
    mounted.unmount();
    await settle();
    await settle();
    expect(puts).toEqual([{ words: ["Agetor", "Kubernetes"] }, { words: ["Agetor", "Kubernetes"] }]);
    expect(served.settings.words).toEqual(["Agetor", "Kubernetes"]);
  });

  test("R2-S13: closing the section while a save runs queues the last typed words behind it, in order", async () => {
    putMode = "hold";
    await type("Agetor\nKubernetes");
    await blur();
    expect(puts).toHaveLength(1);
    // Focused again, typed more, then the dialog closes around the box (no blur fires).
    await type("Agetor\nKubernetes\nGo");
    mounted.unmount();
    await settle();
    expect(puts, "the second save must wait for the first to answer").toHaveLength(1);
    putMode = "ok";
    release.splice(0).forEach((r) => r());
    await settle();
    await settle();
    expect(puts).toEqual([{ words: ["Agetor", "Kubernetes"] }, { words: ["Agetor", "Kubernetes", "Go"] }]);
    expect(served.settings.words).toEqual(["Agetor", "Kubernetes", "Go"]);
  });

  test("R2-S13: closing the section with words that match the save in flight sends nothing more", async () => {
    putMode = "hold";
    await type("Agetor\nKubernetes");
    await blur();
    await type("Agetor\nKubernetes");
    mounted.unmount();
    putMode = "ok";
    release.splice(0).forEach((r) => r());
    await settle();
    expect(puts).toEqual([{ words: ["Agetor", "Kubernetes"] }]);
  });

  // R5-N1: an error belongs to the newest save of its setting.
  const errorShown = (): boolean => findHost(mounted.root, "dictation-settings-error") !== null;
  const clickSwitch = async (): Promise<void> => {
    (node("dictation-enabled").props["onClick"] as (e: unknown) => void)({ defaultPrevented: false });
    await settle();
  };

  test("R5-N1: an older words save that fails after a newer one was asked for leaves no error and no retry", async () => {
    putMode = "holdfail";
    await type("Agetor\nKubernetes");
    await blur(); // save 1 in flight
    await type("Agetor\nGo");
    await blur(); // save 2 queued behind it
    expect(puts).toEqual([{ words: ["Agetor", "Kubernetes"] }]);
    putMode = "ok";
    release.splice(0).forEach((r) => r()); // save 1 fails; save 2 then succeeds
    await settle();
    await settle();
    expect(puts).toEqual([{ words: ["Agetor", "Kubernetes"] }, { words: ["Agetor", "Go"] }]);
    expect(served.settings.words).toEqual(["Agetor", "Go"]);
    expect(errorShown(), "the newer save worked: nothing is wrong").toBe(false);
    expect(findHost(mounted.root, "dictation-words-retry")).toBeNull();
  });

  test("R5-N1: the newest save of a setting is the one whose failure is shown, and it stays until that setting is saved again", async () => {
    putMode = "fail";
    await clickSwitch();
    expect(errorShown()).toBe(true);
    putMode = "ok";
    await clickSwitch();
    expect(errorShown(), "saving the same setting again replaced its error").toBe(false);
  });

  test("R5-N1: undoing the words does not clear another setting's error", async () => {
    putMode = "fail";
    await clickSwitch(); // the switch's save fails: an error that belongs to the switch
    expect(errorShown()).toBe(true);
    await type("Agetor\nKubernetes");
    await blur(); // the words' save fails too
    expect(findHost(mounted.root, "dictation-words-retry")).not.toBeNull();
    await type("Agetor");
    await blur(); // back at the stored words: the words' own error and retry go
    expect(findHost(mounted.root, "dictation-words-retry")).toBeNull();
    expect(errorShown(), "the switch's save still failed").toBe(true);
  });

  // R6-S5: the System Settings button's own error slot clears when the button is pressed again, and the newest error is the one shown.
  const errorText = (): string => {
    const text = (n: HostNode | { text: string }): string => ("text" in n ? n.text : n.children.map(text).join(""));
    const n = findHost(mounted.root, "dictation-settings-error");
    return n ? text(n) : "";
  };
  const pressMic = async (): Promise<void> => {
    (node("dictation-settings-open-mic-settings").props["onClick"] as () => void)();
    await settle();
  };

  test("R6-S5: 'Couldn't open System Settings.' goes away when the button is pressed again and works", async () => {
    micMode = "fail";
    await pressMic();
    expect(errorText()).toBe("Couldn't open System Settings.");
    micMode = "ok";
    await pressMic();
    expect(errorShown(), "the second press worked: the message is gone").toBe(false);
  });

  test("R6-S5: a save that fails after that message shows its own error, not the older one", async () => {
    micMode = "fail";
    await pressMic();
    expect(errorText()).toBe("Couldn't open System Settings.");
    putMode = "fail";
    await clickSwitch();
    expect(errorText()).toBe("Couldn't save the setting. Try again.");
    // And the other way round: the newest error wins whichever slot it is in.
    await pressMic();
    expect(errorText()).toBe("Couldn't open System Settings.");
  });

  test("R5-N1: closing Settings while a words save is in flight that then fails still sends the words (the box's own text, once)", async () => {
    putMode = "holdfail";
    await type("Agetor\nKubernetes");
    await blur();
    await type("Agetor\nKubernetes"); // the same words as the save in flight
    mounted.unmount();
    putMode = "ok";
    release.splice(0).forEach((r) => r()); // the save fails after the section closed
    await settle();
    await settle();
    expect(puts).toEqual([{ words: ["Agetor", "Kubernetes"] }, { words: ["Agetor", "Kubernetes"] }]);
    expect(served.settings.words).toEqual(["Agetor", "Kubernetes"]);
  });
});

// ---------------------------------------------------------------------------
// R2-S4: the model dictation uses must be one that is on disk or on its way
// ---------------------------------------------------------------------------

describe("R2-S4: a download that ends leaves dictation on a model that works", () => {
  type Put = Record<string, unknown>;
  type ModelState = DictationStatus["models"][number]["state"];
  let served: DictationStatus;
  let puts: Put[];
  let downloads: string[];
  let mounted: Mounted;

  const setModel = (id: "turbo" | "small", state: ModelState): void => {
    served = { ...served, models: served.models.map((m) => (m.id === id ? { ...m, state } : m)) };
  };
  const node = (id: string): HostNode => {
    const n = findHost(mounted.root, id);
    expect(n, `no ${id} in the section`).not.toBeNull();
    return n!;
  };
  const press = async (testId: string): Promise<void> => {
    (node(testId).props["onClick"] as () => void)();
    await settle();
  };
  /** The core's events for one model, as `App.tsx` forwards them. */
  const event = async (
    modelId: "turbo" | "small",
    phase: "downloading" | "ready" | "cancelled" | "failed",
    error?: "network",
  ): Promise<void> => {
    applyDictationModelEvent({ type: "dictation_model", modelId, phase, receivedBytes: phase === "ready" ? 1 : 0, totalBytes: 1, ...(error ? { error } : {}) });
    await settle();
  };
  const chosen = (): string => served.settings.model;

  async function boot(models: Record<"turbo" | "small", ModelState>, model: "turbo" | "small" = "turbo"): Promise<void> {
    served = {
      helper: "ok",
      settings: { enabled: true, model, language: "auto", words: [] },
      models: [
        { id: "turbo", state: models.turbo, receivedBytes: 0 },
        { id: "small", state: models.small, receivedBytes: 0 },
      ],
    };
    __setDictationApiForTests({
      getDictation: async () => served,
      putDictationSettings: async (patch: Put) => {
        puts.push(patch);
        served = { ...served, settings: { ...served.settings, ...patch } } as DictationStatus;
        return served;
      },
      startDictationModelDownload: async (id: "turbo" | "small") => {
        downloads.push(id);
        setModel(id, "downloading");
      },
      cancelDictationModelDownload: async (id: "turbo" | "small") => setModel(id, "absent"),
    } as unknown as DictationApi);
    await refreshStatus();
    mounted = mountHost(React.createElement(DictationSection));
    await settle();
  }

  beforeEach(() => {
    __resetDictationStoreForTests();
    puts = [];
    downloads = [];
  });
  afterEach(() => {
    mounted?.unmount();
    __setDictationApiForTests(null);
    __resetDictationStoreForTests();
  });

  test("Light, then Best accuracy, then cancel Light: when Best is ready, dictation uses it", async () => {
    await boot({ turbo: "absent", small: "absent" });
    await press("dictation-download-small");
    expect(chosen()).toBe("small");
    await press("dictation-download-turbo");
    expect(chosen(), "Light is on its way: the choice stays").toBe("small");
    await event("small", "downloading");
    await event("turbo", "downloading");
    await press("dictation-cancel-small");
    await event("small", "cancelled");
    // Best is still on its way and nothing is ready yet: nothing to switch to.
    expect(chosen()).toBe("small");
    setModel("turbo", "ready");
    await event("turbo", "ready");
    expect(puts).toEqual([{ model: "small" }, { model: "turbo" }]);
    expect(chosen()).toBe("turbo");
    expect(node("dictation-chosen-note").children.map((c) => ("text" in c ? c.text : "")).join("")).toBe("Dictation uses Best accuracy.");
  });

  test("the same, with the panel closed while the downloads end: the next time the section opens it adopts the ready model", async () => {
    await boot({ turbo: "absent", small: "absent" }, "small");
    mounted.unmount();
    setModel("turbo", "ready");
    await refreshStatus();
    mounted = mountHost(React.createElement(DictationSection));
    await settle();
    expect(puts).toEqual([{ model: "turbo" }]);
  });

  test("a failed download of the chosen model, with the other one ready, switches to the ready one", async () => {
    await boot({ turbo: "ready", small: "absent" }, "small");
    await event("small", "failed", "network");
    expect(puts).toEqual([{ model: "turbo" }]);
    expect(chosen()).toBe("turbo");
  });

  test("round 1 (R-M7): Download Light with Best absent still chooses Light, and only once", async () => {
    await boot({ turbo: "absent", small: "absent" });
    await press("dictation-download-small");
    await event("small", "downloading");
    expect(puts).toEqual([{ model: "small" }]);
    setModel("small", "ready");
    await event("small", "ready");
    expect(puts).toEqual([{ model: "small" }]);
  });

  test("cancelling the only download changes nothing: no model is ready, so none is adopted", async () => {
    await boot({ turbo: "absent", small: "absent" });
    await press("dictation-download-small");
    await event("small", "downloading");
    await press("dictation-cancel-small");
    await event("small", "cancelled");
    expect(puts).toEqual([{ model: "small" }]);
    expect(chosen()).toBe("small");
  });

  test("a failed download with nothing ready changes nothing", async () => {
    await boot({ turbo: "absent", small: "absent" });
    await press("dictation-download-small");
    await event("small", "failed", "network");
    expect(puts).toEqual([{ model: "small" }]);
  });

  test("two ready models: the user's pick stays, and picking the other is not flipped back", async () => {
    await boot({ turbo: "ready", small: "ready" }, "small");
    expect(puts, "a ready choice is never overridden").toEqual([]);
    await press("dictation-use-turbo");
    await press("dictation-use-small");
    expect(puts).toEqual([{ model: "turbo" }, { model: "small" }]);
    expect(chosen()).toBe("small");
  });

  test("a chosen model that is downloading is not replaced by a ready one", async () => {
    await boot({ turbo: "ready", small: "downloading" }, "small");
    expect(puts).toEqual([]);
  });

  test("a switch that fails is not retried in a loop", async () => {
    await boot({ turbo: "ready", small: "absent" }, "small");
    // The first attempt was made at mount; make the next ones fail and re-announce the same status.
    puts.length = 0;
    __setDictationApiForTests({
      getDictation: async () => served,
      putDictationSettings: async (patch: Put) => {
        puts.push(patch);
        throw new Error("core down");
      },
    } as unknown as DictationApi);
    served = { ...served, settings: { ...served.settings, model: "small" } };
    await refreshStatus();
    await settle();
    await settle();
    expect(puts.length).toBeLessThanOrEqual(1);
  });
});
