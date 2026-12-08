// Settings → Dictation (docs/plans/agetor-whisper.md §4 T9, §10 Wave 1 rules): the words
// box shows what the core will store, the language list hides what the light model does
// not have, and the section reads the store. Pure helpers plus static markup; no DOM here.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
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
