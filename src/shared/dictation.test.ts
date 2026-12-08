// The dictation contract shared by the core and the webview (docs/plans/agetor-whisper.md §3.11, TT2): the model
// catalog and its pinned download, settings normalization, the framed audio body, the expected-words list and the
// rules that turn a raw transcript into field text. Pure functions, no I/O.
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_DICTATION_MODEL,
  DICTATION_BUILTIN_WORDS,
  DICTATION_LANGUAGES,
  DICTATION_LIMITS,
  DICTATION_MAX_REQUEST_ID_LENGTH,
  DICTATION_MAX_WORDS,
  DICTATION_MAX_WORD_LENGTH,
  DICTATION_MODELS,
  DICTATION_MODEL_BASE,
  DICTATION_PREF_KEYS,
  DICTATION_PREF_PREFIX,
  DICTATION_SMALL_UNSUPPORTED_LANGUAGES,
  cleanWord,
  decodeDictationBody,
  dictationModel,
  dictationSettingsFromPreferences,
  dictationSettingsToPreferences,
  encodeDictationBody,
  expectedWords,
  formatTranscript,
  isDictationModelId,
  isDictationPreferenceKey,
  normalizeDictationSettings,
  wellFormed,
  type DictationMeta,
  type DictationSettings,
} from "./dictation.ts";

const DEFAULTS: DictationSettings = { enabled: true, model: "turbo", language: "auto", words: [] };

/** A body with an arbitrary meta section (a string is used verbatim, anything else is JSON) and `pcmBytes` of audio. */
function rawBody(meta: unknown, pcmBytes = 2): Uint8Array {
  const m = new TextEncoder().encode(typeof meta === "string" ? meta : JSON.stringify(meta));
  const b = new Uint8Array(4 + m.length + pcmBytes);
  new DataView(b.buffer).setUint32(0, m.length, true);
  b.set(m, 4);
  return b;
}

const goodMeta = { requestId: "a", languageHint: null, projectWords: [] };

describe("the model catalog", () => {
  test("pins the two models, in order, with the plan's bytes and hashes", () => {
    expect(DICTATION_MODELS.map((m) => [m.id, m.file, m.bytes, m.sha256, m.licence])).toEqual([
      ["turbo", "ggml-large-v3-turbo-q5_0.bin", 574041195, "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2", "MIT"],
      ["small", "ggml-small-q5_1.bin", 190085487, "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb", "MIT"],
    ]);
    expect(DEFAULT_DICTATION_MODEL).toBe("turbo");
    for (const m of DICTATION_MODELS) {
      expect(m.sha256).toMatch(/^[0-9a-f]{64}$/);
      // A catalog file name is a bare name: it is joined to a folder and appended to the download base.
      expect(m.file).toBe(m.file.replace(/[/\\]/g, ""));
    }
  });

  test("the download base is Hugging Face at a pinned 40-hex commit, never a branch", () => {
    expect(DICTATION_MODEL_BASE).toBe("https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1");
    expect(DICTATION_MODEL_BASE).toMatch(/^https:\/\/huggingface\.co\/ggerganov\/whisper\.cpp\/resolve\/[0-9a-f]{40}$/);
    expect(DICTATION_MODEL_BASE.endsWith("/")).toBe(false);
  });

  test("isDictationModelId and dictationModel agree with the table", () => {
    expect(isDictationModelId("turbo")).toBe(true);
    expect(isDictationModelId("small")).toBe(true);
    for (const bad of ["Turbo", "base", "", null, undefined, 3, {}, ["turbo"]]) expect(isDictationModelId(bad)).toBe(false);
    expect(dictationModel("small").file).toBe("ggml-small-q5_1.bin");
    expect(() => dictationModel("nope" as never)).toThrow();
  });
});

describe("languages", () => {
  test("auto is first, codes are unique, and the rest are sorted by English name", () => {
    expect(DICTATION_LANGUAGES[0]).toEqual({ code: "auto", label: "Detect automatically" });
    const codes = DICTATION_LANGUAGES.map((l) => l.code);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes.length).toBeGreaterThanOrEqual(100);
    const labels = DICTATION_LANGUAGES.slice(1).map((l) => l.label);
    expect(labels).toEqual([...labels].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    for (const code of ["pt", "en", "zh", "ja", "yue"]) expect(codes).toContain(code);
  });

  test("the light model does not have Cantonese: yue is the one unsupported language", () => {
    expect(DICTATION_SMALL_UNSUPPORTED_LANGUAGES).toEqual(["yue"]);
    expect(DICTATION_LANGUAGES.map((l) => l.code)).toContain("yue");
  });
});

describe("limits and the isDictationPreferenceKey rule", () => {
  test("the limits are the plan's numbers", () => {
    expect(DICTATION_LIMITS).toEqual({
      sampleRate: 16000,
      maxSeconds: 600,
      earlyDetectSeconds: 10,
      holdMs: 500,
      idleUnloadMs: 300_000,
      warmEveryMs: 60_000,
      maxMetaBytes: 16_384,
    });
    expect(DICTATION_MAX_WORDS).toBe(100);
    expect(DICTATION_MAX_WORD_LENGTH).toBe(60);
    expect(DICTATION_MAX_REQUEST_ID_LENGTH).toBe(128);
  });

  test("a key is a dictation preference exactly when it starts with `dictation.`", () => {
    expect(DICTATION_PREF_PREFIX).toBe("dictation.");
    for (const key of DICTATION_PREF_KEYS) expect(isDictationPreferenceKey(key)).toBe(true);
    for (const key of ["dictation.", "dictation.anything", "dictation.words.extra"]) expect(isDictationPreferenceKey(key)).toBe(true);
    for (const key of ["dictation", "Dictation.model", "dictationmodel", "x.dictation.model", " dictation.model", "lastModel:dictation.", "", "theme"]) {
      expect(isDictationPreferenceKey(key)).toBe(false);
    }
  });
});

describe("normalizeDictationSettings", () => {
  test.each([
    ["null", null],
    ["a number", 5],
    ["a string", "x"],
    ["an array", [1, 2]],
    ["undefined", undefined],
    ["an empty object", {}],
  ])("%s gives the defaults", (_name, raw) => {
    expect(normalizeDictationSettings(raw)).toEqual(DEFAULTS);
  });

  test("a bad field falls back on its own, a good one is kept", () => {
    expect(normalizeDictationSettings({ enabled: "yes", model: "huge", language: "xx", words: "git" })).toEqual(DEFAULTS);
    expect(normalizeDictationSettings({ enabled: false, model: "small", language: "pt", words: ["Agetor"] })).toEqual({
      enabled: false,
      model: "small",
      language: "pt",
      words: ["Agetor"],
    });
    expect(normalizeDictationSettings({ enabled: false, model: "huge" })).toEqual({ ...DEFAULTS, enabled: false });
  });

  test("words: at most 100 of at most 60 characters, trimmed, de-duplicated without case, controls become spaces", () => {
    expect(normalizeDictationSettings({ words: Array.from({ length: 200 }, (_, i) => `w${i}`) }).words).toHaveLength(100);
    expect(normalizeDictationSettings({ words: ["x".repeat(100)] }).words).toEqual(["x".repeat(60)]);
    expect(normalizeDictationSettings({ words: ["  Git ", "git", "GIT", "a\u0000b", "pull\trequest", "", "  ", 5, null] }).words).toEqual(["Git", "a b", "pull request"]);
  });

  test("a word is cut by code point, never inside a surrogate pair", () => {
    const word = "😀".repeat(61);
    const [out] = normalizeDictationSettings({ words: [word] }).words;
    expect(Array.from(out!)).toHaveLength(60);
    expect(out).toBe("😀".repeat(60));
    expect(out).toBe(wellFormed(out!));
  });

  test("the stored preference strings round-trip, and an unset or unreadable key reads as its default", () => {
    const settings: DictationSettings = { enabled: false, model: "small", language: "de", words: ["a", "b"] };
    const stored = dictationSettingsToPreferences(settings);
    expect(Object.keys(stored).sort()).toEqual([...DICTATION_PREF_KEYS].sort());
    expect(stored["dictation.words"]).toBe('["a","b"]');
    expect(dictationSettingsFromPreferences((k) => stored[k])).toEqual(settings);
    expect(dictationSettingsFromPreferences(() => null)).toEqual(DEFAULTS);
    expect(dictationSettingsFromPreferences(() => undefined)).toEqual(DEFAULTS);
    expect(dictationSettingsFromPreferences((k) => (k === "dictation.words" ? "{bad" : null))).toEqual(DEFAULTS);
    expect(dictationSettingsFromPreferences((k) => (k === "dictation.enabled" ? "maybe" : k === "dictation.model" ? "gigantic" : null))).toEqual(DEFAULTS);
  });
});

describe("cleanWord and wellFormed", () => {
  test("wellFormed replaces a lone surrogate with U+FFFD and leaves a pair alone", () => {
    expect(wellFormed("a\ud800b")).toBe("a�b");
    expect(wellFormed("a\udc00")).toBe("a�");
    expect(wellFormed("ok 😀")).toBe("ok 😀");
    expect(new TextDecoder("utf-8", { fatal: true }).decode(new TextEncoder().encode(wellFormed("x\ud83d")))).toBe("x�");
  });

  test("cleanWord collapses controls and runs of space, trims, and caps at 60 code points", () => {
    expect(cleanWord("  pull \t\n request  ")).toBe("pull request");
    expect(cleanWord("\u0000\u0001")).toBe("");
    expect(cleanWord("   ")).toBe("");
    expect(cleanWord("a\ud800b")).toBe("a�b");
    expect(cleanWord("é".repeat(70))).toBe("é".repeat(60));
    // A cut that leaves trailing whitespace is trimmed again.
    expect(cleanWord("a".repeat(59) + " " + "b".repeat(5))).toBe("a".repeat(59));
  });
});

describe("expectedWords", () => {
  test("the user's words come first, then the project's, then the built-in ones", () => {
    const out = expectedWords(["Agetor", "GIT"], ["main", "agetor"]);
    expect(out.slice(0, 3)).toEqual(["Agetor", "GIT", "main"]);
    expect(out[3]).toBe("GitHub");
    expect(out.slice(3)).toContain("Claude Code");
  });

  test("de-duplicated without case, the first spelling wins (so the user's capitalization beats the built-in term)", () => {
    const out = expectedWords(["github", "TYPESCRIPT"], ["Github", "typescript"]);
    expect(out.filter((w) => w.toLowerCase() === "github")).toEqual(["github"]);
    expect(out.filter((w) => w.toLowerCase() === "typescript")).toEqual(["TYPESCRIPT"]);
    expect(new Set(out.map((w) => w.toLowerCase())).size).toBe(out.length);
  });

  test("blank and non-string entries are skipped and words are trimmed", () => {
    expect(expectedWords(["  spaced  ", "", "  ", 7 as never, null as never], []).slice(0, 1)).toEqual(["spaced"]);
    expect(expectedWords([], []).length).toBe(DICTATION_BUILTIN_WORDS.length);
    expect(expectedWords([], [])).toEqual([...DICTATION_BUILTIN_WORDS]);
  });

  test("the built-in list has no duplicates and every term fits the 60 character word limit", () => {
    expect(new Set(DICTATION_BUILTIN_WORDS.map((w) => w.toLowerCase())).size).toBe(DICTATION_BUILTIN_WORDS.length);
    expect(DICTATION_BUILTIN_WORDS.every((w) => w.length > 0 && w.length <= DICTATION_MAX_WORD_LENGTH)).toBe(true);
  });
});

describe("the framed audio body", () => {
  const pcm = new Int16Array([0, 1, -1, 32767, -32768, 12345]);

  test("round-trips meta and audio, including non-ASCII text and a view with an offset", () => {
    const meta: DictationMeta = { requestId: "r-é-1", languageHint: "pt", projectWords: ["Agetor", "ação"] };
    const body = encodeDictationBody(meta, pcm);
    const view = new DataView(body.buffer, body.byteOffset);
    expect(view.getUint32(0, true)).toBe(new TextEncoder().encode(JSON.stringify(meta)).length);
    const dec = decodeDictationBody(body);
    expect(dec?.meta).toEqual(meta);
    expect(Array.from(new Int16Array(dec!.pcm.slice().buffer))).toEqual(Array.from(pcm));

    const shifted = new Uint8Array(body.length + 3);
    shifted.set(body, 3);
    expect(decodeDictationBody(shifted.subarray(3))?.meta.requestId).toBe("r-é-1");
  });

  test("an empty recording and a null hint decode", () => {
    const dec = decodeDictationBody(encodeDictationBody({ requestId: "x", languageHint: null, projectWords: [] }, new Int16Array(0)));
    expect(dec?.meta.languageHint).toBeNull();
    expect(dec?.pcm.length).toBe(0);
  });

  test("a project list too long for the meta limit loses trailing words instead of producing a body the decoder refuses", () => {
    const many = Array.from({ length: 5000 }, (_, i) => `word${i}`);
    const body = encodeDictationBody({ requestId: "a", languageHint: null, projectWords: many }, new Int16Array(2));
    expect(new DataView(body.buffer, body.byteOffset).getUint32(0, true)).toBeLessThanOrEqual(DICTATION_LIMITS.maxMetaBytes);
    const dec = decodeDictationBody(body);
    expect(dec).not.toBeNull();
    expect(dec!.meta.projectWords.length).toBeGreaterThan(0);
    expect(dec!.meta.projectWords.length).toBeLessThan(5000);
    // What is kept is a prefix: the order of the words is the order the helper adds them.
    expect(dec!.meta.projectWords).toEqual(many.slice(0, dec!.meta.projectWords.length));
  });

  test.each([
    ["an empty body", () => new Uint8Array(0)],
    ["a body shorter than the header", () => new Uint8Array([1, 0])],
    ["a meta length over the cap", () => {
      const b = new Uint8Array(8);
      new DataView(b.buffer).setUint32(0, DICTATION_LIMITS.maxMetaBytes + 1, true);
      return b;
    }],
    ["a meta length past the end of the body", () => {
      const b = new Uint8Array(8);
      new DataView(b.buffer).setUint32(0, 100, true);
      return b;
    }],
    ["meta that is not JSON", () => rawBody("{nope")],
    ["meta that is invalid UTF-8", () => new Uint8Array([2, 0, 0, 0, 0xff, 0xfe])],
    ["meta that is an array", () => rawBody([])],
    ["meta that is a string", () => rawBody('"str"')],
    ["a numeric request id", () => rawBody({ ...goodMeta, requestId: 5 })],
    ["an empty request id", () => rawBody({ ...goodMeta, requestId: "" })],
    ["a request id over 128 characters", () => rawBody({ ...goodMeta, requestId: "r".repeat(DICTATION_MAX_REQUEST_ID_LENGTH + 1) })],
    ["a non-string hint", () => rawBody({ ...goodMeta, languageHint: 3 })],
    ["project words that are not an array", () => rawBody({ ...goodMeta, projectWords: "git" })],
    ["a non-string project word", () => rawBody({ ...goodMeta, projectWords: [1] })],
    ["an odd number of audio bytes", () => rawBody(goodMeta, 3)],
  ])("%s decodes to null, never throws", (_name, make) => {
    expect(decodeDictationBody(make())).toBeNull();
  });

  test("a value that is not a Uint8Array decodes to null", () => {
    expect(decodeDictationBody(null as never)).toBeNull();
    expect(decodeDictationBody("text" as never)).toBeNull();
    expect(decodeDictationBody([1, 2, 3] as never)).toBeNull();
  });

  test("a request id of exactly 128 characters is accepted", () => {
    const id = "r".repeat(DICTATION_MAX_REQUEST_ID_LENGTH);
    expect(decodeDictationBody(rawBody({ ...goodMeta, requestId: id }))?.meta.requestId).toBe(id);
  });

  test("a hint the catalog does not know, and `auto`, are no hint; a known one is kept", () => {
    for (const hint of ["zz", "auto", "PT", "pt-BR", ""]) {
      expect(decodeDictationBody(rawBody({ ...goodMeta, languageHint: hint }))?.meta.languageHint).toBeNull();
    }
    expect(decodeDictationBody(rawBody({ ...goodMeta, languageHint: "yue" }))?.meta.languageHint).toBe("yue");
  });

  test("project words are cleaned like the user's: controls collapse, empty ones go, long ones are cut", () => {
    const dec = decodeDictationBody(rawBody({ ...goodMeta, projectWords: ["  my\tproject ", "", "\u0000", "z".repeat(90), "a\ud800b"] }));
    expect(dec?.meta.projectWords).toEqual(["my project", "z".repeat(60), "a�b"]);
  });
});

describe("formatTranscript", () => {
  const f = formatTranscript;

  test("prose: one leading space unless the text before the caret ends in whitespace, an opening bracket or nothing", () => {
    expect(f("world", "prose", "hello")).toBe(" world");
    expect(f("world", "prose", "hello ")).toBe("world");
    expect(f("world", "prose", "hello\n")).toBe("world");
    expect(f("world", "prose", "hello\t")).toBe("world");
    expect(f("world", "prose", "")).toBe("world");
    for (const open of ["(", "[", "{"]) expect(f("world", "prose", `x ${open}`)).toBe("world");
    for (const close of [")", "]", "}", ".", ",", "!"]) expect(f("world", "prose", `x${close}`)).toBe(" world");
  });

  test("prose keeps a final period and internal line breaks, and turns CR, CRLF, U+2028 and U+2029 into \\n", () => {
    expect(f("  Hello there.  ", "prose", "")).toBe("Hello there.");
    expect(f("a\r\nb\rc d e", "prose", "")).toBe("a\nb\nc\nd\ne");
  });

  test("control characters are dropped, a tab included, and nothing left stays empty (even after text)", () => {
    expect(f("he\u0000l\u0007lo\u001b\u007f\u009f", "prose", "")).toBe("hello");
    expect(f("a\tb", "prose", "")).toBe("ab");
    expect(f("  \n\t ", "prose", "abc")).toBe("");
    expect(f("\u0000\u0001", "prose", "abc")).toBe("");
    expect(f("", "title", "abc")).toBe("");
  });

  test("title: line breaks become single spaces and one final period or ideographic full stop goes", () => {
    expect(f("Fix the bug.", "title", "")).toBe("Fix the bug");
    expect(f("バグを直す。", "title", "")).toBe("バグを直す");
    expect(f("Wait...", "title", "")).toBe("Wait..");
    expect(f("one\n\n  two\nthree", "title", "")).toBe("one two three");
    expect(f("more", "title", "Fix")).toBe(" more");
    expect(f("more", "title", "Fix (")).toBe("more");
    expect(f("more.", "title", "Fix ")).toBe("more");
  });

  test("search follows the title rules, adds no leading space to an empty box, and a lone period is nothing", () => {
    expect(f("find me.", "search", "")).toBe("find me");
    expect(f("two", "search", "one")).toBe(" two");
    expect(f("a\nb", "search", "")).toBe("a b");
    expect(f(".", "search", "x")).toBe("");
    expect(f("。", "title", "x")).toBe("");
  });
});
