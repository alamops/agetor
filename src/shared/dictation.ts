// Shared by both processes — must stay free of runtime imports from either
// side (same rule at-refs.ts / clone-input.ts document). This is the contract
// of voice dictation (docs/plans/agetor-whisper.md §3.11): the model catalog,
// the settings and how they are stored, the framed audio body the webview
// posts to the core, the expected-words list and the rules that turn a raw
// transcript into text for a field. The Bun side (helper manager, routes) and
// the webview (controller, Settings) both import it, so there is one
// definition of each.

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

export type DictationModelId = "turbo" | "small";

export interface DictationModel {
  id: DictationModelId;
  /** User-facing text for pickers: name, size and one plain line. */
  label: string;
  /** File name under the dictation models folder and under the download base. */
  file: string;
  /** Exact size of the file in bytes. Checked on download and on every load. */
  bytes: number;
  /** Lowercase hex SHA-256 of the file. */
  sha256: string;
  /** Licence of the model weights, shown in Settings. */
  licence: string;
}

/**
 * The catalog. Both files come from Hugging Face at the pinned revision in
 * `DICTATION_MODEL_BASE` and nowhere else (plan D4). The first entry is the
 * default. A change to a row here changes what a user downloads, so the bytes
 * and hash are the values checked on 2026-12-06 (plan §2.4).
 */
export const DICTATION_MODELS: readonly DictationModel[] = [
  {
    id: "turbo",
    label: "Best accuracy (574 MB): the most accurate choice for many languages, and the one most people should keep.",
    file: "ggml-large-v3-turbo-q5_0.bin",
    bytes: 574041195,
    sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
    licence: "MIT",
  },
  {
    id: "small",
    label: "Light (190 MB): a smaller download that uses less memory, a little less accurate.",
    file: "ggml-small-q5_1.bin",
    bytes: 190085487,
    sha256: "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb",
    licence: "MIT",
  },
];

/** A file `DICTATION_MODEL_BASE/<model.file>` is the download URL. Pinned to a commit, never a branch. */
export const DICTATION_MODEL_BASE =
  "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1";

export const DEFAULT_DICTATION_MODEL: DictationModelId = "turbo";

export function isDictationModelId(v: unknown): v is DictationModelId {
  return typeof v === "string" && DICTATION_MODELS.some((m) => m.id === v);
}

/** The catalog row for an id. */
export function dictationModel(id: DictationModelId): DictationModel {
  const found = DICTATION_MODELS.find((m) => m.id === id);
  // `id` is a DictationModelId, so a miss means the type and the table drifted.
  if (!found) throw new Error(`unknown dictation model: ${String(id)}`);
  return found;
}

// ---------------------------------------------------------------------------
// Languages
// ---------------------------------------------------------------------------

// Whisper large-v3's language codes (its tokenizer table), English labels.
const WHISPER_LANGUAGES: readonly (readonly [string, string])[] = [
  ["af", "Afrikaans"], ["am", "Amharic"], ["ar", "Arabic"], ["as", "Assamese"],
  ["az", "Azerbaijani"], ["ba", "Bashkir"], ["be", "Belarusian"], ["bg", "Bulgarian"],
  ["bn", "Bengali"], ["bo", "Tibetan"], ["br", "Breton"], ["bs", "Bosnian"],
  ["ca", "Catalan"], ["cs", "Czech"], ["cy", "Welsh"], ["da", "Danish"],
  ["de", "German"], ["el", "Greek"], ["en", "English"], ["es", "Spanish"],
  ["et", "Estonian"], ["eu", "Basque"], ["fa", "Persian"], ["fi", "Finnish"],
  ["fo", "Faroese"], ["fr", "French"], ["gl", "Galician"], ["gu", "Gujarati"],
  ["ha", "Hausa"], ["haw", "Hawaiian"], ["he", "Hebrew"], ["hi", "Hindi"],
  ["hr", "Croatian"], ["ht", "Haitian Creole"], ["hu", "Hungarian"], ["hy", "Armenian"],
  ["id", "Indonesian"], ["is", "Icelandic"], ["it", "Italian"], ["ja", "Japanese"],
  ["jw", "Javanese"], ["ka", "Georgian"], ["kk", "Kazakh"], ["km", "Khmer"],
  ["kn", "Kannada"], ["ko", "Korean"], ["la", "Latin"], ["lb", "Luxembourgish"],
  ["ln", "Lingala"], ["lo", "Lao"], ["lt", "Lithuanian"], ["lv", "Latvian"],
  ["mg", "Malagasy"], ["mi", "Maori"], ["mk", "Macedonian"], ["ml", "Malayalam"],
  ["mn", "Mongolian"], ["mr", "Marathi"], ["ms", "Malay"], ["mt", "Maltese"],
  ["my", "Myanmar"], ["ne", "Nepali"], ["nl", "Dutch"], ["nn", "Nynorsk"],
  ["no", "Norwegian"], ["oc", "Occitan"], ["pa", "Punjabi"], ["pl", "Polish"],
  ["ps", "Pashto"], ["pt", "Portuguese"], ["ro", "Romanian"], ["ru", "Russian"],
  ["sa", "Sanskrit"], ["sd", "Sindhi"], ["si", "Sinhala"], ["sk", "Slovak"],
  ["sl", "Slovenian"], ["sn", "Shona"], ["so", "Somali"], ["sq", "Albanian"],
  ["sr", "Serbian"], ["su", "Sundanese"], ["sv", "Swedish"], ["sw", "Swahili"],
  ["ta", "Tamil"], ["te", "Telugu"], ["tg", "Tajik"], ["th", "Thai"],
  ["tk", "Turkmen"], ["tl", "Tagalog"], ["tr", "Turkish"], ["tt", "Tatar"],
  ["uk", "Ukrainian"], ["ur", "Urdu"], ["uz", "Uzbek"], ["vi", "Vietnamese"],
  ["yi", "Yiddish"], ["yo", "Yoruba"], ["yue", "Cantonese"], ["zh", "Chinese"],
];

/** "auto" first (detect on every recording), then every Whisper language by English name. */
export const DICTATION_LANGUAGES: readonly { code: string; label: string }[] = [
  { code: "auto", label: "Detect automatically" },
  ...WHISPER_LANGUAGES.map(([code, label]) => ({ code, label })).sort((a, b) =>
    a.label < b.label ? -1 : a.label > b.label ? 1 : 0,
  ),
];

// ---------------------------------------------------------------------------
// Expected words
// ---------------------------------------------------------------------------

/** Terms a developer says out loud, so the model is primed to spell them as written (plan D10). Each is at most 60 characters. */
export const DICTATION_BUILTIN_WORDS: readonly string[] = [
  "git", "GitHub", "GitLab", "Bitbucket", "pull request", "merge request", "commit", "rebase",
  "cherry-pick", "branch", "worktree", "repository", "monorepo", "diff", "changelog", "tmux",
  "endpoint", "webhook", "localhost", "API", "REST", "GraphQL", "JSON", "YAML", "SQL",
  "SQLite", "Postgres", "Redis", "TypeScript", "JavaScript", "Node.js", "Bun", "npm", "pnpm",
  "yarn", "React", "Next.js", "Vite", "Tailwind", "Electron", "Electrobun", "Swift", "SwiftUI",
  "Kotlin", "Python", "Rust", "Go", "Docker", "Kubernetes", "kubectl", "Terraform", "AWS",
  "Cloudflare", "Vercel", "OAuth", "JWT", "CORS", "SSE", "WebSocket", "HTTP", "HTTPS", "CLI",
  "TUI", "SDK", "IDE", "VS Code", "Xcode", "Claude", "Claude Code", "Codex", "OpenCode",
  "Gemini", "Copilot", "MCP", "LLM", "prompt", "token", "refactor", "async", "await",
  "middleware", "linter", "typecheck", "CI", "pipeline", "stack trace", "regex", "README",
];

/**
 * The words the model is primed with: the user's list first, then the project's
 * names, then the built-in terms. Deduplicated case-insensitively, keeping the
 * first spelling, so the user's own capitalization wins. The helper adds them
 * in this order until its token budget runs out, which is why order matters.
 */
export function expectedWords(user: string[], project: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of [user, project, DICTATION_BUILTIN_WORDS]) {
    for (const raw of list) {
      if (typeof raw !== "string") continue;
      const word = raw.trim();
      if (!word) continue;
      const key = word.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(word);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export const DICTATION_LIMITS: {
  sampleRate: 16000;
  maxSeconds: 600;
  earlyDetectSeconds: 10;
  holdMs: 500;
  idleUnloadMs: 300_000;
  warmEveryMs: 60_000;
  maxMetaBytes: 16_384;
} = {
  sampleRate: 16000,
  maxSeconds: 600,
  earlyDetectSeconds: 10,
  holdMs: 500,
  idleUnloadMs: 300_000,
  warmEveryMs: 60_000,
  maxMetaBytes: 16_384,
};

/** The user's word list: at most this many entries of at most this many characters. */
export const DICTATION_MAX_WORDS = 100;
export const DICTATION_MAX_WORD_LENGTH = 60;

// ---------------------------------------------------------------------------
// Settings and how they are stored
// ---------------------------------------------------------------------------

export interface DictationSettings {
  enabled: boolean;
  model: DictationModelId;
  language: string;
  words: string[];
}

/**
 * Settings live in the generic `preferences` table under this prefix. The
 * generic `PUT /preferences/:key` route refuses the prefix (`PUT /dictation/settings`
 * is the one writer, so every value passes `normalizeDictationSettings`):
 *
 *   dictation.enabled   "true" | "false"
 *   dictation.model     a DictationModelId
 *   dictation.language  "auto" or a code in DICTATION_LANGUAGES
 *   dictation.words     a JSON array of strings, e.g. `["Agetor","worktree"]`
 *
 * A missing or unreadable key reads as its default.
 */
export const DICTATION_PREF_PREFIX = "dictation.";
export const DICTATION_PREF_ENABLED = "dictation.enabled";
export const DICTATION_PREF_MODEL = "dictation.model";
export const DICTATION_PREF_LANGUAGE = "dictation.language";
export const DICTATION_PREF_WORDS = "dictation.words";

export const DICTATION_PREF_KEYS: readonly string[] = [
  DICTATION_PREF_ENABLED,
  DICTATION_PREF_MODEL,
  DICTATION_PREF_LANGUAGE,
  DICTATION_PREF_WORDS,
];

export function isDictationPreferenceKey(key: string): boolean {
  return key.startsWith(DICTATION_PREF_PREFIX);
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** `s` with every unpaired UTF-16 surrogate replaced by U+FFFD, so it always encodes to valid UTF-8 and JSON. */
export function wellFormed(s: string): string {
  return s.replace(LONE_SURROGATE, "\ufffd");
}

/** One expected word as the helper wants it: control characters and runs of space collapsed, cut at 60 code points (never inside a pair), well-formed. Empty when nothing is left. */
export function cleanWord(item: string): string {
  const spaced = wellFormed(item).replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  return Array.from(spaced).slice(0, DICTATION_MAX_WORD_LENGTH).join("").trim();
}

/** Languages the light model doesn't have: Whisper small knows 99, so Cantonese would be read as another token. The settings UI hides them for it. */
export const DICTATION_SMALL_UNSUPPORTED_LANGUAGES: readonly string[] = ["yue"];

/** The longest request id the framed body accepts; the helper echoes it back on every answer. */
export const DICTATION_MAX_REQUEST_ID_LENGTH = 128;

function cleanWords(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    // A control character (a tab, a line break) separates words: it becomes a space, not nothing.
    const word = cleanWord(item);
    if (!word) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(word);
    if (out.length >= DICTATION_MAX_WORDS) break;
  }
  return out;
}

/** Any value, from a route body or stored preferences, to settings. A bad field falls back to its default; nothing throws. */
export function normalizeDictationSettings(raw: unknown): DictationSettings {
  const obj = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : true,
    model: isDictationModelId(obj.model) ? obj.model : DEFAULT_DICTATION_MODEL,
    language:
      typeof obj.language === "string" && DICTATION_LANGUAGES.some((l) => l.code === obj.language)
        ? obj.language
        : "auto",
    words: cleanWords(obj.words),
  };
}

/** Stored preference strings (null or undefined when a key is unset) to settings. */
export function dictationSettingsFromPreferences(read: (key: string) => string | null | undefined): DictationSettings {
  const enabled = read(DICTATION_PREF_ENABLED);
  let words: unknown = [];
  const storedWords = read(DICTATION_PREF_WORDS);
  if (typeof storedWords === "string") {
    try {
      words = JSON.parse(storedWords);
    } catch {
      words = [];
    }
  }
  return normalizeDictationSettings({
    enabled: enabled === "true" ? true : enabled === "false" ? false : undefined,
    model: read(DICTATION_PREF_MODEL) ?? undefined,
    language: read(DICTATION_PREF_LANGUAGE) ?? undefined,
    words,
  });
}

/** Settings to the preference key → string pairs `dictationSettingsFromPreferences` reads back. */
export function dictationSettingsToPreferences(settings: DictationSettings): Record<string, string> {
  return {
    [DICTATION_PREF_ENABLED]: settings.enabled ? "true" : "false",
    [DICTATION_PREF_MODEL]: settings.model,
    [DICTATION_PREF_LANGUAGE]: settings.language,
    [DICTATION_PREF_WORDS]: JSON.stringify(settings.words),
  };
}

// ---------------------------------------------------------------------------
// Status and errors
// ---------------------------------------------------------------------------

export interface DictationStatus {
  helper: "ok" | "missing";
  settings: DictationSettings;
  models: {
    id: DictationModelId;
    state: "absent" | "partial" | "downloading" | "verifying" | "ready";
    receivedBytes: number;
  }[];
}

export type DictationErrorCode =
  | "busy"
  | "helper-missing"
  | "helper-crashed"
  | "model-missing"
  | "model-mismatch"
  | "timeout"
  | "cancelled"
  | "too-long"
  | "bad-request"
  | "no-space"
  | "network"
  | "internal";

// ---------------------------------------------------------------------------
// The framed audio body
// ---------------------------------------------------------------------------

export interface DictationMeta {
  requestId: string;
  /** A language code the caller already knows, or null to let the helper decide. */
  languageHint: string | null;
  /** The project's names (repository, branch, @-mentioned files) for the expected words. */
  projectWords: string[];
}

const HEADER_BYTES = 4;
const KNOWN_LANGUAGE_CODES: ReadonlySet<string> = new Set(DICTATION_LANGUAGES.map((l) => l.code));
const textEncoder = new TextEncoder();

/**
 * One request body: a uint32 little-endian meta length, the meta as UTF-8 JSON,
 * then the audio as PCM signed 16-bit little-endian. If the meta would exceed
 * `maxMetaBytes`, trailing project words are dropped until it fits, so a long
 * list never makes a body the decoder refuses.
 */
export function encodeDictationBody(meta: DictationMeta, pcm: Int16Array): Uint8Array {
  const words = [...meta.projectWords];
  let metaBytes = textEncoder.encode(JSON.stringify({ ...meta, projectWords: words }));
  while (metaBytes.length > DICTATION_LIMITS.maxMetaBytes && words.length > 0) {
    words.pop();
    metaBytes = textEncoder.encode(JSON.stringify({ ...meta, projectWords: words }));
  }
  const out = new Uint8Array(HEADER_BYTES + metaBytes.length + pcm.length * 2);
  const view = new DataView(out.buffer);
  view.setUint32(0, metaBytes.length, true);
  out.set(metaBytes, HEADER_BYTES);
  const pcmStart = HEADER_BYTES + metaBytes.length;
  // Int16Array is in the platform's byte order; Agetor runs on little-endian machines only (Apple silicon), which is the wire format.
  out.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), pcmStart);
  return out;
}

/** The inverse of `encodeDictationBody`. Null on any malformation; never throws. */
export function decodeDictationBody(body: Uint8Array): { meta: DictationMeta; pcm: Uint8Array } | null {
  try {
    if (!(body instanceof Uint8Array) || body.length < HEADER_BYTES) return null;
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const metaLength = view.getUint32(0, true);
    if (metaLength > DICTATION_LIMITS.maxMetaBytes) return null;
    const pcmStart = HEADER_BYTES + metaLength;
    if (pcmStart > body.length) return null;
    const pcmLength = body.length - pcmStart;
    if (pcmLength % 2 !== 0) return null;
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(HEADER_BYTES, pcmStart)),
    );
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const m = parsed as Record<string, unknown>;
    if (typeof m.requestId !== "string" || m.requestId.length === 0 || m.requestId.length > DICTATION_MAX_REQUEST_ID_LENGTH) return null;
    if (m.languageHint !== null && typeof m.languageHint !== "string") return null;
    if (!Array.isArray(m.projectWords) || !m.projectWords.every((w) => typeof w === "string")) return null;
    // A hint the catalog doesn't know ("zz", "auto") is no hint; project words get the same cleaning as the user's, so one odd name never breaks the helper's line.
    const hint = m.languageHint !== null && m.languageHint !== "auto" && KNOWN_LANGUAGE_CODES.has(m.languageHint) ? m.languageHint : null;
    const projectWords = (m.projectWords as string[]).map(cleanWord).filter((w) => w.length > 0);
    return {
      meta: { requestId: m.requestId, languageHint: hint, projectWords },
      pcm: body.subarray(pcmStart),
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Turning a transcript into field text
// ---------------------------------------------------------------------------

/** Where the text goes: a multi-line box, a one-line title, or a search box. */
export type DictationFieldKind = "prose" | "title" | "search";

// Control characters other than line breaks (\n, and \r / U+2028 / U+2029, which are turned into \n first).
const NON_BREAK_CONTROLS = /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

// Scripts whose words are not separated by spaces. Script_Extensions, not Script, so the long-vowel mark (ー) and the CJK
// punctuation that is shared between Han and the kana count too. Hangul is NOT here: Korean is written with spaces.
const NO_SPACE_SCRIPT = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]/u;
// CJK and full-width punctuation (、。〈〉《》「」『』【】〔〕・，．！？：；（）［］｛｝ and the half-width forms): it carries its own
// spacing, so nothing is put after it (a letter, such as 々 or 〇, is not punctuation).
const CJK_PUNCTUATION = /[\u3001-\u3004\u3008-\u3020\u3030\u303d-\u303f\u30fb\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/u;
// Marks after which the next word belongs to the mark: opening brackets and quotes of every script. A straight quote is ambiguous
// (opening or closing), so it is not here.
const OPENING_MARKS = new Set([
  "(", "[", "{", "\u00bf", "\u00a1", "\u00ab", "\u2018", "\u201a", "\u201c", "\u201e", "\u2039", "\u300c", "\u300e", "\u3010", "\u3008",
  "\u300a", "\u3014", "\uff08", "\uff3b", "\uff5b",
]);
// Opening marks that other languages use to CLOSE a quote: German, Czech and Slovak close with the first two (“ ‘), Danish and
// Hungarian with « and ‹ in the guillemet style (»…«). They glue the next word only where an opening mark can stand
// (`opensAt`), so "Er sagte „Hallo.“" + "Danach" keeps its space.
const AMBIGUOUS_OPENERS = new Set(["\u201c", "\u2018", "\u00ab", "\u2039"]);
// The two prefixes "@" (a mention, a file reference) and "#" (a tag). They belong to the next word only as a single mark that starts
// a word: "see @" and "#" at the start of a field do, but "C#" and "##" end the word before them and take the space.
const PREFIX_MARKS = new Set(["@", "#"]);
// Marks that end a phrase and so belong to the words before them.
const CLOSING_MARKS = new Set([")", "]", "}", ",", ";", "\u201d", "\u2019", "\u203a", "\u00bb"]);
// Marks that end a sentence or a thought and are not words: after one, what the text before it ended in still decides the space
// (a closing quote or an ellipsis between two scripts written without spaces takes none).
const TRAILING_MARKS = new Set(["\u201d", "\u2019", "\u2026"]);

/** The end of `before` without its combining marks: the only part the spacing rules read (a field can hold a long text, so never the whole of it). */
function tailOf(before: string): string {
  return before.slice(-16).replace(/\p{M}+$/u, "");
}

/** The last character of `before` that is not a combining mark (Thai, Khmer and Myanmar words end in marks), as a whole code point. */
function lastBaseChar(before: string): string {
  const base = before.replace(/\p{M}+$/u, "");
  const chars = Array.from(base.length > 4 ? base.slice(-4) : base);
  return chars[chars.length - 1] ?? "";
}

/**
 * Whether the mark at `chars[i]` opens a quote or bracket here. An opening mark always does, except the four that other
 * languages close a quote with: those open only at the start, after whitespace, after another opening mark, or after a script
 * written without spaces or CJK punctuation (他说“ + 你好 is one run of Chinese).
 */
function opensAt(chars: readonly string[], i: number): boolean {
  const mark = chars[i] ?? "";
  if (!OPENING_MARKS.has(mark)) return false;
  if (!AMBIGUOUS_OPENERS.has(mark)) return true;
  const prev = chars[i - 1];
  return prev === undefined || /\s/u.test(prev) || opensAt(chars, i - 1) || NO_SPACE_SCRIPT.test(prev) || CJK_PUNCTUATION.test(prev);
}

// Marks that end a sentence or a clause, or follow a number: nothing starts a word with them, so the words before them keep them glued
// ("hello|." stays "hello world.", "|%" after "50"). The closing brackets and quotes of `CLOSING_MARKS`, the CJK and full-width
// punctuation and a combining mark (it belongs to the character before it) are the same kind.
const SENTENCE_MARKS = new Set([".", ":", "!", "?", "%", "\u2026", "\u00b7"]);
// The same kind in every other script: Arabic and Urdu "؟ ، ؛ ۔", Devanagari "।", Armenian "։", Ethiopic "።" and the rest of Unicode's
// terminal punctuation (R7-S1). One of these ends a phrase, so the words before it keep it glued.
const TERMINAL_PUNCTUATION = /\p{Terminal_Punctuation}/u;
function endsPhrase(mark: string): boolean {
  return SENTENCE_MARKS.has(mark) || TERMINAL_PUNCTUATION.test(mark);
}
// What closes a pair that opens with a low quote: German and Czech „ closes with “ or ” and ‚ with ‘ or ’.
const LOW_QUOTE_CLOSERS: Readonly<Record<string, readonly string[]>> = { "\u201e": ["\u201c", "\u201d"], "\u201a": ["\u2018", "\u2019"] };

/**
 * The pairs that are open at the end of `before`, on its last line (R6-S2): a straight double quote or a backtick with an odd count
 * (the last one opened it), and a low quote („ or ‚) with no closer after it. The apostrophe is not counted: it is a mark inside a
 * word as often as a quote. A pair never reaches across a line break.
 */
function openPairs(before: string): { straight: boolean; tick: boolean; low: string[] } {
  const line = before.slice(before.lastIndexOf("\n") + 1);
  let straight = false;
  let tick = false;
  const low: string[] = [];
  for (const ch of line) {
    if (ch === '"') straight = !straight;
    else if (ch === "`") tick = !tick;
    else if (ch in LOW_QUOTE_CLOSERS) low.push(ch);
    else {
      const open = low[low.length - 1];
      if (open !== undefined && LOW_QUOTE_CLOSERS[open]!.includes(ch)) low.pop();
    }
  }
  return { straight, tick, low };
}

/** `before` ends in the mark that opened a pair that is still open ("say \"|", "run `|", "„|"): the words start inside it. */
function endsInOpenerOfPair(before: string, after = ""): boolean {
  const last = lastBaseChar(before);
  if (last !== '"' && last !== "`" && !(last in LOW_QUOTE_CLOSERS)) return false;
  const open = openPairs(before);
  if (last in LOW_QUOTE_CLOSERS) return open.low[open.low.length - 1] === last;
  // A straight quote or backtick right after a word ('5" wide', 'x"') closes or abbreviates: only one that starts a word opens.
  if (!(last === '"' ? open.straight : open.tick) || !before.endsWith(last)) return false;
  // The mark that is open right before the caret with its own closer right after it ('title="|"', '["a","|"]') holds the words, whatever
  // came before it (R7-S2); otherwise only a mark that starts a word opens.
  if (Array.from(after.slice(0, 2))[0] === last) return true;
  return startsWordAfter(before.slice(0, before.length - last.length));
}

/** `first`, the character right after the insertion point, closes a pair that is open before it ("`git |`", "„Welt|“"). */
function closesOpenPair(before: string, first: string): boolean {
  if (first !== '"' && first !== "`" && !Object.values(LOW_QUOTE_CLOSERS).some((c) => c.includes(first))) return false;
  const open = openPairs(before);
  if (first === '"') return open.straight;
  if (first === "`") return open.tick;
  const innermost = open.low[open.low.length - 1];
  return innermost !== undefined && LOW_QUOTE_CLOSERS[innermost]!.includes(first);
}

/**
 * Whether new words inserted right after `before` need a space of their own. Not after whitespace or an opening bracket or quote,
 * nor after an "@" or "#" that starts a word ("C#" and "##" are not one), nor after full-width punctuation, nor between two scripts written without spaces (Chinese then Japanese, Thai then Thai), nor
 * before text that starts with a closing mark. Everything else keeps the space it always had, a Han or kana character next to a
 * Latin word included (the usual spacing between Chinese or Japanese and Latin words).
 */
function needsLeadingSpace(before: string, text: string, after = ""): boolean {
  const first = Array.from(text.slice(0, 2))[0] ?? "";
  if (CLOSING_MARKS.has(first) || CJK_PUNCTUATION.test(first)) return false;
  // Inside an open pair the mark right before the words opens it, and the words belong to it (R6-S2 rule 2).
  if (endsInOpenerOfPair(before, after)) return false;
  return needsSpaceBetween(before, first);
}

// Marks that start a word only where a word can start, and close one right after a word: a straight quote (it opens and closes
// alike), a backtick (inline code), a slash (a path), and any emoji. The four curly and guillemet marks other languages close a
// quote with (`AMBIGUOUS_OPENERS`) behave the same way. What comes before the insertion point says which of the two it is.
const CONTEXT_MARKS = new Set(["`", '"', "'", "/"]);
const EMOJI = /\p{Extended_Pictographic}/u;

/**
 * Whether a mark right after `before` starts a word: at the start of the field, after whitespace, after an opening mark, after a
 * script written without spaces or after CJK punctuation. Right after a word it closes one ("„Hallo|“", "dog|'s", "a|/b").
 */
function startsWordAfter(before: string): boolean {
  const chars = Array.from(tailOf(before));
  const prev = chars[chars.length - 1];
  return prev === undefined || /\s/u.test(prev) || opensAt(chars, chars.length - 1) || NO_SPACE_SCRIPT.test(prev) || CJK_PUNCTUATION.test(prev);
}

/**
 * Whether the text before the insertion point leaves a word to start here: the start of the field, whitespace, or an opening mark.
 * A Han, kana or Thai character or CJK punctuation before the caret is not enough (R7-S1): `startsWordAfter` counts those because a
 * quote after them opens, but a mark AFTER the words that follow them does not start a word ("东京|-大阪", "他说|“你好”").
 */
function atWordStart(before: string): boolean {
  const chars = Array.from(tailOf(before));
  const prev = chars[chars.length - 1];
  return prev === undefined || /\s/u.test(prev) || opensAt(chars, chars.length - 1);
}

/**
 * Whether the words just inserted need a space after them, because the text after the insertion point starts with a character
 * that begins a word: a letter, a digit, an "@" or "#", an opening bracket or quote. A mark that opens or closes depending on
 * what comes before it (a straight quote, a backtick, a slash, an emoji, “ ‘ « ‹) starts a word only when `before`, the text
 * before the insertion point, is where a word can start: after whitespace it does, right after a word it closes one and takes
 * none ("„Hallo|“ sagte er" keeps its closing mark glued). Whitespace, punctuation, a closing mark or nothing at all takes none
 * ("hello|." stays "hello world."). Same script and mark rules as the space before the words.
 */
function needsTrailingSpace(text: string, before: string, after: string): boolean {
  const first = Array.from(after.slice(0, 2))[0] ?? "";
  if (!first || /\s/u.test(first)) return false;
  // Inside an open pair the mark right after the words closes it (R6-S2 rule 2).
  if (closesOpenPair(before, first)) return false;
  let starts: boolean;
  if (atWordStart(before)) {
    // The words start a word here (the start of the field, after whitespace, after an opening mark): whatever follows starts a word
    // too, unless it ends a phrase or a sentence (R6-S2 rule 3).
    starts = !(CLOSING_MARKS.has(first) || endsPhrase(first) || CJK_PUNCTUATION.test(first) || /\p{M}/u.test(first));
  } else {
    // Right after a word only something that clearly begins one takes a space; a mark that can close ("dog|'s", "a|/b") does not.
    starts = /[\p{L}\p{N}]/u.test(first) || PREFIX_MARKS.has(first) || (OPENING_MARKS.has(first) && !AMBIGUOUS_OPENERS.has(first));
  }
  if (!starts) return false;
  return needsSpaceBetween(text, first);
}

/** The rules the two sides share: `left` ends right where `first` (the first character of what follows, not whitespace) begins. */
function needsSpaceBetween(left: string, first: string): boolean {
  const last = lastBaseChar(left);
  if (!last || /\s/u.test(last)) return false;
  if (CJK_PUNCTUATION.test(last)) return false;
  const tail = Array.from(tailOf(left));
  if (opensAt(tail, tail.length - 1)) return false;
  if (PREFIX_MARKS.has(last) && startsWord(left)) return false;
  if (NO_SPACE_SCRIPT.test(last) && NO_SPACE_SCRIPT.test(first)) return false;
  // A closing quote, apostrophe or ellipsis: the script it follows decides, so "他说”" + "你好" is one run of Chinese and "wait…" + "你好" is not.
  if (TRAILING_MARKS.has(last) && NO_SPACE_SCRIPT.test(first)) {
    const chars = Array.from(tailOf(left));
    while (chars.length > 0 && TRAILING_MARKS.has(chars[chars.length - 1] as string)) chars.pop();
    const word = chars[chars.length - 1] ?? "";
    return !(NO_SPACE_SCRIPT.test(word) || CJK_PUNCTUATION.test(word));
  }
  return true;
}

/**
 * Whether the "@" or "#" that ends `before` is a single mark that starts a word: the first character of the text, or right after
 * whitespace or an opening bracket or quote. "C#" (a letter before it) and "##" (another mark before it) are not.
 */
function startsWord(before: string): boolean {
  const chars = Array.from(tailOf(before));
  const prev = chars[chars.length - 2];
  return prev === undefined || /\s/u.test(prev) || opensAt(chars, chars.length - 2) || NO_SPACE_SCRIPT.test(prev) || CJK_PUNCTUATION.test(prev);
}

/**
 * Raw model output to the text to insert. Trims and drops control characters
 * except line breaks. A title or search box also turns line breaks into single
 * spaces and loses its final run of "." "。" or "…" (a dictated sentence ends in
 * one, a title doesn't; "Wait..." leaves "Wait", not "Wait.."). Every kind adds
 * one leading space when `before` (the field's text before the caret) ends in
 * something that takes one (`needsLeadingSpace`: not whitespace, an opening
 * bracket or quote, a word-initial "@" or "#" or full-width punctuation, and not between two
 * scripts written without spaces), so the new words don't glue onto the old
 * ones; an empty field gets none. `after` is the text after the insertion
 * point (empty when the words go at the end): when it starts a word the words
 * get one trailing space by the same rules (`needsTrailingSpace`), so "fix the |login bug"
 * does not become "fix the Broken.login bug". `selected` is the text the words replace (it sits between `before` and `after`): a
 * side gets a space only if the selection had whitespace at that edge, so a replaced word keeps its joins. Inside an open pair of
 * quotes or backticks on the same line (an odd count of `"` or a backtick, or a „ with no closer) there is no space between either
 * mark and the words, and at a word start whatever follows gets a space unless it is whitespace, a sentence mark or a closing
 * mark (R6-S2). A closing quote that other languages
 * also use to open one (“ ‘ « ‹) glues only where an opening mark can stand. An
 * empty result stays empty.
 */
export function formatTranscript(raw: string, kind: DictationFieldKind, before: string, after = "", selected = ""): string {
  let text = raw
    .replace(/\r\n|[\r\u2028\u2029]/g, "\n")
    .replace(NON_BREAK_CONTROLS, "")
    .trim();
  if (kind !== "prose") {
    text = text.replace(/\s*\n\s*/g, " ").trim();
    text = text.replace(/(?:\s*[.\u3002\u2026])+$/u, "").trim();
  }
  if (!text) return "";
  // A replaced selection keeps its joins (R6-S2 rule 1): the words take the place of the selection, so a side gets a space only if the
  // selection itself had whitespace at that edge ("open [src]/app.ts" + "lib" is "open lib/app.ts", not "open lib /app.ts").
  if ((selected === "" || /^\s/u.test(selected)) && needsLeadingSpace(before, text, after)) text = ` ${text}`;
  // A selection that had whitespace at its start has just got it back as the leading space: the words now stand after whitespace, so the
  // trailing side is judged from there ("run[ foo ]/path" + "bar" is "run bar /path", R7-S2).
  const judgedBefore = selected !== "" && text.startsWith(" ") ? `${before} ` : before;
  if ((selected === "" || /\s$/u.test(selected)) && needsTrailingSpace(text, judgedBefore, after)) text = `${text} `;
  return text;
}
