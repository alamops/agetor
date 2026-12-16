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

/** A valid body whose meta is exactly `bytes` long (JSON allows the spaces at its end). */
function metaOfBytes(bytes: number): Uint8Array {
  return rawBody(JSON.stringify(goodMeta).padEnd(bytes, " "));
}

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
    // Well formed in every other way: only the cap refuses it.
    ["a whole, valid meta one byte over the cap", () => metaOfBytes(DICTATION_LIMITS.maxMetaBytes + 1)],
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

  test("a meta of exactly the cap is accepted", () => {
    expect(decodeDictationBody(metaOfBytes(DICTATION_LIMITS.maxMetaBytes))?.meta.requestId).toBe("a");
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
    // R-N5: a run of final periods goes, not just the last one (the old rule left "Wait.." behind)
    expect(f("Wait...", "title", "")).toBe("Wait");
    expect(f("Wait....", "title", "")).toBe("Wait");
    expect(f("Wait…", "title", "")).toBe("Wait");
    expect(f("バグ。。", "title", "")).toBe("バグ");
    expect(f("Wait. . .", "title", "")).toBe("Wait");
    expect(f("v1.2.", "title", "")).toBe("v1.2");
    expect(f("e.g. this", "title", "")).toBe("e.g. this");
    expect(f("Is it done?", "title", "")).toBe("Is it done?");
    expect(f("...", "search", "x")).toBe("");
    expect(f("find me...", "search", "")).toBe("find me");
    expect(f("Wait...", "prose", "")).toBe("Wait..."); // prose keeps its punctuation
    expect(f("one\n\n  two\nthree", "title", "")).toBe("one two three");
    expect(f("more", "title", "Fix")).toBe(" more");
    expect(f("more", "title", "Fix (")).toBe("more");
    expect(f("more.", "title", "Fix ")).toBe("more");
  });

  // R-S19: the one leading space is skipped where it is wrong, and kept where it was right.
  test("no space between two scripts that are written without spaces: Han, Hiragana, Katakana, Thai, Lao, Khmer, Myanmar", () => {
    expect(f("你好", "prose", "今天天气很好")).toBe("你好"); // Han, Han
    expect(f("你好。", "prose", "今天天气很好")).toBe("你好。");
    expect(f("ありがとう", "prose", "お願いします")).toBe("ありがとう"); // Hiragana, Hiragana
    expect(f("東京へ", "prose", "私は")).toBe("東京へ"); // Han, Hiragana
    expect(f("カタカナ", "prose", "ひらがな")).toBe("カタカナ"); // Hiragana, Katakana
    expect(f("コーヒー", "prose", "ミルクティー")).toBe("コーヒー"); // the long-vowel mark ends a Katakana word
    expect(f("你好", "prose", "𠮷野家")).toBe("你好"); // a Han character outside the BMP is one character
    expect(f("สวัสดี", "prose", "ขอบคุณครับ")).toBe("สวัสดี"); // Thai (the last letter ends in a combining mark)
    expect(f("ຂອບໃຈ", "prose", "ສະບາຍດີ")).toBe("ຂອບໃຈ"); // Lao
    expect(f("អរគុណ", "prose", "សួស្តី")).toBe("អរគុណ"); // Khmer
    expect(f("မင်္ဂလာပါ", "prose", "ကျေးဇူးတင်ပါတယ်")).toBe("မင်္ဂလာပါ"); // Myanmar
    for (const kind of ["title", "search"] as const) expect(f("你好", kind, "今天")).toBe("你好");
    // an ideographic variation selector (a combining mark with no script of its own) after a Han character does not hide it
    expect(f("你好", "prose", "葛\u{E0100}")).toBe("你好");
  });

  test("a space stays where the script uses one: Latin, Hangul and every Han-to-Latin or Latin-to-Han join", () => {
    expect(f("world", "prose", "hello")).toBe(" world");
    expect(f("안녕하세요", "prose", "감사합니다")).toBe(" 안녕하세요"); // Hangul is written with spaces
    expect(f("world", "prose", "你好")).toBe(" world"); // decision: Han to Latin keeps the space (the usual spacing between Chinese and Latin words)
    expect(f("你好", "prose", "hello")).toBe(" 你好"); // and Latin to Han
    expect(f("2024", "prose", "你好")).toBe(" 2024");
    expect(f("你好", "prose", "감사합니다")).toBe(" 你好"); // Hangul next to Han: Hangul text takes spaces
  });

  test("no space after full-width punctuation, whatever follows it", () => {
    for (const mark of ["。", "，", "、", "！", "？", "；", "：", "）", "」", "』", "】", "》", "・"]) {
      expect(f("你好", "prose", `今天${mark}`)).toBe("你好");
      expect(f("Hello", "prose", `今天${mark}`)).toBe("Hello");
    }
    expect(f("hello", "prose", "Done.")).toBe(" hello"); // ASCII punctuation still takes a space
  });

  test("no space after an opening quote or bracket of any script, nor after a lone @ or # that starts a word", () => {
    // The four marks that German, Czech, Danish and others also use to CLOSE a quote (R4-S2) open only after whitespace, so they are in the second list with a space before them.
    for (const open of ["(", "[", "{", "\u300c", "\u300e", "\uff08", "\u3010", "\u300a", "\u3008", "\u3014", "\uff3b", "\uff5b", "\u201e"]) {
      expect(f("world", "prose", `x ${open}`)).toBe("world");
      expect(f("world", "title", `x${open}`)).toBe("world");
    }
    for (const open of ["\u201c", "\u2018", "\u00ab", "\u2039"]) {
      expect(f("world", "prose", `x ${open}`)).toBe("world");
      expect(f("world", "title", `x ${open}`)).toBe("world");
    }
    for (const prefix of ["@", "#"]) {
      expect(f("world", "prose", `x ${prefix}`)).toBe("world");
      expect(f("world", "title", `x ${prefix}`)).toBe("world");
    }
    // a Latin closing quote or bracket still ends a word (a full-width one is covered above), and a straight quote is ambiguous, so it keeps the space it always had
    for (const close of ["\u201d", "\u2019", ")", "\"", "'"]) expect(f("world", "prose", `x${close}`)).toBe(" world");
  });

  // R2-S5: "@" and "#" are prefixes only as a single mark that starts the text or a word. After a word they end it ("C#", "F#", "##").
  test("@ and # glue the next word only as a single mark at the start or after whitespace; after a word or another mark they take the space (R2-S5)", () => {
    expect(f("and", "prose", "I use C#")).toBe(" and");
    expect(f("and", "prose", "F#")).toBe(" and");
    expect(f("x", "prose", "##")).toBe(" x");
    expect(f("x", "prose", "see @@")).toBe(" x");
    expect(f("world", "title", "x@")).toBe(" world");
    expect(f("world", "title", "x#")).toBe(" world");
    expect(f("user", "prose", "@")).toBe("user"); // a lone mark that starts the text
    expect(f("user", "prose", "@")).not.toBe(" user");
    expect(f("tag", "prose", "x #")).toBe("tag");
    expect(f("tag", "prose", "x\n#")).toBe("tag"); // after a line break
    expect(f("user", "prose", "mail (@")).toBe("user"); // a mark that follows an opening bracket still starts a word
    expect(f("user", "search", "#")).toBe("user");
    // what always worked and still does
    expect(f("world", "prose", "hello")).toBe(" world");
    expect(f("hi", "prose", "He said \u201c")).toBe("hi");
    expect(f("@file", "prose", "see")).toBe(" @file");
    expect(f("#tag", "prose", "x")).toBe(" #tag");
    expect(f("你好", "prose", "今天")).toBe("你好");
  });

  // R4-S2: German, Czech, Danish and others close a quote with U+201C, U+2018, U+00AB or U+2039, so they open only where an opening mark can stand.
  test("a quote mark that is also a closing mark glues the next word only where it opens (R4-S2)", () => {
    expect(f("Danach ging er.", "prose", "Er sagte \u201eHallo.\u201c")).toBe(" Danach ging er.");
    expect(f("dalsi", "prose", "Rekl \u201eAhoj\u201c")).toBe(" dalsi");
    expect(f("og", "prose", "Han sagde \u00bbhej\u00ab")).toBe(" og"); // Danish »hej«
    expect(f("x", "prose", "\u2018hi\u2019")).toBe(" x");
    expect(f("world", "prose", "x\u201c")).toBe(" world"); // after a letter it closes
    expect(f("world", "prose", "x\u2039")).toBe(" world");
    expect(f("world", "prose", "9\u00ab")).toBe(" world");
    // where they open
    expect(f("hi", "prose", "\u201c")).toBe("hi"); // the start of the field
    expect(f("hi", "prose", "He said \u201c")).toBe("hi");
    expect(f("hi", "prose", "He said\n\u201c")).toBe("hi");
    expect(f("hi", "prose", "(\u201c")).toBe("hi"); // right after another opening mark
    expect(f("hi", "prose", "\u201c\u2018")).toBe("hi");
    expect(f("你好", "prose", "他说\u201c")).toBe("你好"); // after a script written without spaces
    expect(f("你好", "prose", "他说。\u201c")).toBe("你好"); // after CJK punctuation
    expect(f("hello", "prose", "สวัสดี\u201c")).toBe("hello");
    expect(f("hi", "prose", "\u00ab ")).toBe("hi"); // French « with its space
  });

  // R4-N1: a single @ or # right after a script written without spaces (or CJK punctuation) starts a word too.
  test("@ and # after a script written without spaces or CJK punctuation start a word (R4-N1)", () => {
    expect(f("你好", "prose", "今天@")).toBe("你好");
    expect(f("你好", "prose", "今天#")).toBe("你好");
    expect(f("tag", "prose", "今天。#")).toBe("tag");
    expect(f("and", "prose", "I use C#")).toBe(" and"); // a Latin letter before it still ends a word
  });

  // R4-S3: the space after the transcript, when the text after the caret starts a word.
  test("a space is added after the words when the next character starts a word (R4-S3)", () => {
    expect(f("broken", "title", "fix the ", "login bug")).toBe("broken ");
    expect(f("Broken.", "prose", "fix the ", "login bug")).toBe("Broken. ");
    expect(f("broken", "prose", "fix the", "login bug")).toBe(" broken ");
    expect(f("x", "prose", "", "42")).toBe("x ");
    expect(f("x", "prose", "", "\u00c9t\u00e9")).toBe("x "); // a letter with an accent
    expect(f("x", "prose", "see ", "@bob")).toBe("x ");
    expect(f("x", "prose", "", "(note)")).toBe("x ");
    expect(f("x", "prose", "", "\u201cquoted\u201d")).toBe("x ");
    expect(f("x", "prose", "", "\u00bfque?")).toBe("x ");
  });

  test("no space after the words when what follows is whitespace, punctuation, a closing mark or nothing (R4-S3)", () => {
    // `/path` and `'s` left this list in R5-S1: after whitespace they start a word (below); right after a word they close one (below).
    for (const after of ["", " rest", "\nrest", "\trest", ".", ",", ";", ":", "!", "?", ")", "]", "}", "\u201d", "\u2019", "\u00bb", "%", "\u2026", "\u3002", "\u3001", "\uff09", "\u0301"]) {
      expect([after, f("x", "prose", "see ", after)]).toEqual([after, "x"]);
    }
  });

  // R5-S1: the text BEFORE the caret says what the next mark is. After whitespace (or at the start of the field) a backtick, a straight
  // quote, a slash, an emoji, or one of the four marks other languages close a quote with, starts a word and gets a space; right after
  // a word the same mark closes one and gets none.
  test("R5-S1: a mark that starts a word after whitespace gets the space: backtick, straight quotes, a slash, an emoji, “ ‘ « ‹ (the `/path` row moved here from the glued list)", () => {
    for (const after of ["`login` bug", "\"quoted\"", "'quoted'", "/src/a.ts", "\u{1F389} done", "\u201cquoted\u201d", "\u2018quoted\u2019", "\u00abquoted\u00bb", "\u2039quoted\u203a", "'tis"]) {
      expect([after, f("x", "prose", "see ", after)]).toEqual([after, "x "]);
      expect([after, f("x", "prose", "", after)]).toEqual([after, "x "]); // the start of the field is a start too
      expect([after, f("x", "prose", "see\n", after)]).toEqual([after, "x "]); // and so is a line break
    }
    // The review's table, written the way the field reads.
    expect(f("Broken.", "prose", "fix the ", "`login` bug")).toBe("Broken. ");
    expect(f("x", "prose", "fix ", "/src/a.ts")).toBe("x ");
    expect(f("x", "prose", "see ", "\"quoted\"")).toBe("x ");
    expect(f("x", "prose", "", "\u{1F389} done")).toBe("x ");
    // After an opening bracket the same marks still start a word.
    expect(f("x", "prose", "(", "\"quoted\"")).toBe("x ");
  });

  test("R5-S1: right after a word the same marks close it and get no space: `dog|'s`, `say \"hi|\" there`, `a|/b`, a closing backtick", () => {
    expect(f("x", "prose", "the dog", "'s bone")).toBe(" x");
    expect(f("x", "prose", "say \"hi", "\" there")).toBe(" x");
    expect(f("x", "prose", "see a", "/b")).toBe(" x");
    expect(f("x", "prose", "a `b", "` c")).toBe(" x");
    expect(f("x", "prose", "great", "\u{1F389}")).toBe(" x");
    expect(f("x", "prose", "say \u2018hi", "\u2019 there")).toBe(" x");
  });

  test("R5-S1: German and Danish quotes keep their closing mark glued to the words: „Hallo|“ and »hej|«", () => {
    expect(f("Welt", "prose", "\u201eHallo", "\u201c sagte er")).toBe(" Welt"); // „Hallo Welt“ sagte er
    expect(f("du", "prose", "\u00bbhej", "\u00ab sagde han")).toBe(" du"); // »hej du« sagde han
    expect(f("world", "prose", "\u201aHallo", "\u2018 sagte er")).toBe(" world"); // ‚Hallo world‘
    expect(f("x", "prose", "\u2039hej", "\u203a")).toBe(" x"); // ‹hej x›
    // The same marks after whitespace open a quote (a French « with its space, an English “ after a space).
    expect(f("x", "prose", "he said ", "\u201cno\u201d")).toBe("x ");
    expect(f("x", "prose", "il dit ", "\u00abnon\u00bb")).toBe("x ");
    // After a script written without spaces an opening mark can stand, so a quote here is read as opening one. R7-S1 changed what follows from
    // that: Han before the caret no longer makes whatever comes after the words start a word, so no space goes between two runs of Chinese
    // (the R7-S1 "siblings" row `他说|“你好”` pins the same rule).
    expect(f("\u4f60\u597d", "prose", "\u4ed6\u8bf4", "\u201c\u597d\u201d")).toBe("\u4f60\u597d");
  });

  test("R5-S1: sentence punctuation and closing marks never get a space, wherever the caret is", () => {
    for (const before of ["", "see ", "see", "(", "say \""]) {
      for (const after of [".", ",", ";", ":", "!", "?", ")", "]", "}", "\u201d", "\u2019", "\u00bb", "\u203a", "\u2026", "\u3002"]) {
        expect([before, after, f("x", "prose", before, after).endsWith(" ")]).toEqual([before, after, false]);
      }
    }
  });

  test("the words' own last character decides the trailing space the way the first one does (R4-S3)", () => {
    expect(f("(", "prose", "a ", "word")).toBe("("); // ends in an opening mark: it belongs to the next word
    expect(f("see @", "prose", "a ", "user")).toBe("see @");
    expect(f("C#", "prose", "a ", "code")).toBe("C# "); // a mark after a letter ends the word
    expect(f("\u201cquote\u201d", "prose", "a ", "next")).toBe("\u201cquote\u201d ");
    expect(f("你好", "prose", "", "世界")).toBe("你好"); // two scripts written without spaces
    expect(f("你好", "prose", "", "world")).toBe("你好 "); // Han then Latin keeps the usual space
    expect(f("hello", "prose", "", "世界")).toBe("hello ");
    expect(f("你好。", "prose", "", "世界")).toBe("你好。"); // full-width punctuation carries its own spacing
    expect(f("สวัสดี", "prose", "", "ขอบคุณ")).toBe("สวัสดี");
    expect(f("wait\u2026", "prose", "", "word")).toBe("wait\u2026 ");
    expect(f("他说\u201d", "prose", "", "你好")).toBe("他说\u201d"); // closing quote between two no-space scripts
  });

  test("an empty or whitespace transcript stays empty whatever follows (R4-S3)", () => {
    expect(f("   ", "prose", "a ", "word")).toBe("");
    expect(f(".", "title", "a ", "word")).toBe("");
  });

  // R2-N1: a closing quote, apostrophe or ellipsis ends a word but does not make a space between two scripts that have none.
  test("no space after a closing quote or an ellipsis between two scripts written without spaces; a Latin sentence keeps its space (R2-N1)", () => {
    for (const mark of ["\u201d", "\u2019", "\u2026"]) {
      expect(f("你好", "prose", `他说${mark}`)).toBe("你好"); // Han, mark, Han
      expect(f("ありがとう", "prose", `お願い${mark}`)).toBe("ありがとう"); // kana
      expect(f("สวัสดี", "prose", `ขอบคุณ${mark}`)).toBe("สวัสดี"); // Thai (the R-S19 scripts keep their no-space rule)
      expect(f("你好", "title", `他说${mark}`)).toBe("你好");
    }
    expect(f("你好", "prose", "他说\u201c好。\u201d")).toBe("你好"); // closing quote after full-width punctuation
    expect(f("你好", "prose", "他说…\u201d")).toBe("你好"); // two marks in a row
    // Latin keeps its space, and so do the joins where only one side is non-spaced
    expect(f("Then", "prose", "He said \u201chi.\u201d")).toBe(" Then");
    expect(f("and", "prose", "wait\u2026")).toBe(" and");
    expect(f("it", "prose", "I don\u2019t")).toBe(" it");
    expect(f("Then", "prose", "他说\u201d")).toBe(" Then"); // Han before the quote, Latin after: the Chinese-to-Latin space stays
    expect(f("你好", "prose", "He said \u201chi.\u201d")).toBe(" 你好"); // Latin before the quote, Han after
    expect(f("你好", "prose", "wait\u2026")).toBe(" 你好");
  });

  test("no space before text that starts with a closing mark", () => {
    expect(f("，然后", "prose", "你好")).toBe("，然后");
    expect(f("。", "prose", "你好")).toBe("。");
    expect(f(")", "prose", "see (this")).toBe(")");
    expect(f(", and", "prose", "hello")).toBe(", and");
    expect(f("」", "prose", "他说「好")).toBe("」");
    expect(f("and so", "prose", "hello")).toBe(" and so");
    expect(f("...and then", "prose", "hello")).toBe(" ...and then"); // an ellipsis can open a thought: unchanged
  });

  test("search follows the title rules, adds no leading space to an empty box, and a lone period is nothing", () => {
    expect(f("find me.", "search", "")).toBe("find me");
    expect(f("two", "search", "one")).toBe(" two");
    expect(f("a\nb", "search", "")).toBe("a b");
    expect(f(".", "search", "x")).toBe("");
    expect(f("。", "title", "x")).toBe("");
  });
});

// R6-S2 of docs/plans/agetor-whisper-review-6.md. `f(words, kind, before, after, selected)`: `before | after` is the text around the
// caret, `selected` the text the words replace (it sits between them in the field, so it is in neither string).
describe("R6-S2 spaces around dictated words: replaced selection, open quote pairs, word starts", () => {
  const f = formatTranscript;

  test("rule 1: a replaced selection keeps its joins (a space on a side only if the selection had whitespace at that edge)", () => {
    expect(f("lib", "prose", "open ", "/app.ts", "src")).toBe("lib"); // open [src]/app.ts
    expect(f("Anna", "prose", "ask ", "'s team", "Bob")).toBe("Anna"); // ask [Bob]'s team
    expect(f("lib", "prose", "app/", "/x.ts", "old")).toBe("lib"); // app/[old]/x.ts
    expect(f("lib", "prose", "open", "/app.ts", "src")).toBe("lib"); // a join with no space stays one
    expect(f("clients", "prose", "the ", "s are", "server")).toBe("clients"); // R4-S3's cost: server in servers
    // The selection's own whitespace comes back: " world" had a space at its start, "world " one at its end.
    expect(f("there", "prose", "hello", "", " world")).toBe(" there");
    expect(f("there", "prose", "hello ", "bar", "world ")).toBe("there ");
    expect(f("there", "prose", "hello ", "bar", "world")).toBe("there");
    // No selection (a caret): unchanged rules.
    expect(f("lib", "prose", "open ", "/app.ts", "")).toBe("lib "); // open |/app.ts: a path starts a word here
    expect(f("big", "prose", "hello", " world", "")).toBe(" big");
  });

  test("rule 2: inside an open pair of quotes or backticks there is no space between either mark and the words", () => {
    expect(f("hello", "prose", 'say "', '"')).toBe("hello"); // say "|"
    expect(f("status", "prose", "run `git ", "` now")).toBe("status"); // run `git |` now
    expect(f("status", "prose", "run `git", "` now")).toBe(" status"); // right after a word: its own leading space
    expect(f("Welt", "prose", "„", "“ sagte")).toBe("Welt"); // „|“ sagte
    expect(f("Welt", "prose", "„", "” sagte")).toBe("Welt"); // „|” sagte
    expect(f("world", "prose", "„hello ", "“")).toBe("world");
    expect(f("hello", "prose", 'say "', '" now')).toBe("hello");
    expect(f("it", "prose", "a `b` and `", "`")).toBe("it");
    // The pair must be open on this line: an even count, or a quote on an earlier line, is not an open pair.
    expect(f("x", "prose", 'say "a" ', '"b"')).toBe("x ");
    expect(f("x", "prose", 'a "b\nc ', '"')).toBe("x ");
    // The apostrophe is not a pair.
    expect(f("x", "prose", "Bob's ", "'quoted'")).toBe("x ");
    expect(f("hello", "prose", "it's ", "")).toBe("hello");
    // A closed German quote is not open any more.
    expect(f("x", "prose", "„Hallo“ sagte ", "„Nein“")).toBe("x ");
    // ...so the same mark that would close it opens a quote of its own.
    expect(f("dann", "prose", "„ja“ und ", "“quote”")).toBe("dann ");
    // A straight quote closes like the backtick does, with words of the pair before the caret.
    expect(f("world", "prose", 'say "hello ', '"')).toBe("world"); // say "hello |"
    // A straight quote that closed its pair is a word's end, even with a space inside it.
    expect(f("and", "prose", 'say "hi "', "")).toBe(" and");
  });

  test("rule 2: the mark that opened a pair holds the words wherever a word can start", () => {
    // the start of the field, after a space, after a bracket, after Chinese, after CJK punctuation
    for (const before of ['"', 'say "', '("', '他说"', '好。"', "`"]) expect(f("hello", "prose", before, "")).toBe("hello");
    // Right after a word it closes or abbreviates (five inches).
    expect(f("wide", "prose", '5"', "")).toBe(" wide");
  });

  test("rule 3: at a word start anything but whitespace, sentence punctuation or a closing mark gets a trailing space", () => {
    for (const next of ["$HOME", "~/x", "-v", "*bold*", "&&", "|grep", "=1", "+1", "<tag>"]) {
      expect(f("x", "prose", "use ", next)).toBe("x ");
      expect(f("x", "prose", "", next)).toBe("x ");
    }
    for (const next of [" more", "\n", ".", ",", ";", ":", "!", "?", "…", "%", "\u0301", ")", "]", "}", "”", "’", "。", "，"]) {
      expect(f("x", "prose", "use ", next)).toBe("x");
    }
    // Right after a word (a caret inside or at the end of one) the old rules stand: only a letter, digit, @, # or opening mark.
    expect(f("x", "prose", "use", "$HOME")).toBe(" x");
    expect(f("x", "prose", "use", "@bob")).toBe(" x ");
    expect(f("x", "prose", "fix the ", "login bug")).toBe("x ");
  });
});

// R7-S1 and R7-S2 of docs/plans/agetor-whisper-review-7.md. Same notation as above: `f(words, kind, before, after, selected)`.
describe("R7-S1 no space before a mark that ends a phrase in any script, nor inside a run of Chinese or Japanese", () => {
  const f = formatTranscript;

  test("the review's five rows", () => {
    expect(f("الخطأ", "prose", "هل يمكنك إصلاح ", "؟")).toBe("الخطأ");
    expect(f("करो", "prose", "यह ठीक ", "।")).toBe("करो");
    expect(f("可以", "prose", "我觉得", "——但是")).toBe("可以");
    expect(f("駅", "prose", "東京", "-大阪")).toBe("駅");
    expect(f("课", "prose", "语文", "+数学")).toBe("课");
  });

  test("the siblings: other scripts' commas, semicolons and full stops, Greek ano teleia, a slash, a curly quote and an emoji after Han", () => {
    for (const mark of ["،", "؛", "؟", "۔", "։", "।", "॥", "·", "·", "።", "…", "%"]) {
      expect([mark, f("x", "prose", "use ", mark)]).toEqual([mark, "x"]);
    }
    expect(f("页面", "prose", "前端", "/后端")).toBe("页面");
    expect(f("说", "prose", "他说", "“你好”")).toBe("说");
    expect(f("吗", "prose", "你好", "😀")).toBe("吗");
  });

  test("what must keep its space: a Latin letter or digit after Han, a word after whitespace, the start of the field", () => {
    expect(f("你好", "prose", "东京", "Tokyo")).toBe("你好 ");
    expect(f("Tokyo", "prose", "see ", "东京")).toBe("Tokyo ");
    expect(f("你好", "prose", "东京", "2024")).toBe("你好 ");
    expect(f("x", "prose", "use ", "$HOME")).toBe("x ");
    expect(f("x", "prose", "", "-v")).toBe("x ");
    expect(f("x", "prose", "use ", "~/x")).toBe("x ");
    expect(f("x", "prose", "see (", "foo)")).toBe("x ");
    // Right after a word the old rules stand.
    expect(f("x", "prose", "use", "-v")).toBe(" x");
  });
});

describe("R7-S2 an open pair's closer right after the caret, and a replaced selection's own whitespace", () => {
  const f = formatTranscript;

  test("the open quote or backtick is right before the caret and its closer right after it: no spaces", () => {
    expect(f("hello", "prose", 'title="', '"')).toBe("hello");
    expect(f("b", "prose", '["a","', '"]')).toBe("b");
    expect(f("x", "prose", "run `", "`")).toBe("x");
    expect(f("hello", "prose", 'say "', '"')).toBe("hello");
  });

  test("a straight quote that closes or abbreviates still takes its space", () => {
    expect(f("hello", "prose", '5"', "")).toBe(" hello");
    expect(f("hello", "prose", '5"', " wide")).toBe(" hello");
    expect(f("x", "prose", 'say "a" ', '"b"')).toBe("x ");
  });

  test("a replaced selection keeps the whitespace it had at each edge, judged after the leading space was added", () => {
    expect(f("bar", "prose", "run", "/path", " foo ")).toBe(" bar ");
    expect(f("bar", "prose", "", "/path", " foo ")).toBe("bar ");
    expect(f("bar", "prose", "run ", "/path", "foo ")).toBe("bar ");
    expect(f("bar", "prose", "run", "/path", " foo")).toBe(" bar");
    // No whitespace in the selection: the joins stay as they were (R6-S2 rule 1).
    expect(f("lib", "prose", "open ", "/app.ts", "src")).toBe("lib");
    // A closing mark or sentence mark after the selection still takes no space.
    expect(f("bar", "prose", "run", ".", " foo ")).toBe(" bar");
  });
});
