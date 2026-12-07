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

/**
 * Raw model output to the text to insert. Trims and drops control characters
 * except line breaks. A title or search box also turns line breaks into single
 * spaces and loses one final "." or "。". Every kind adds one leading space when
 * `before` (the field's text before the caret) ends in something that is
 * neither whitespace nor an opening bracket, so the new words don't glue onto
 * the old ones; an empty field gets none. An empty result stays empty.
 */
export function formatTranscript(raw: string, kind: DictationFieldKind, before: string): string {
  let text = raw
    .replace(/\r\n|[\r\u2028\u2029]/g, "\n")
    .replace(NON_BREAK_CONTROLS, "")
    .trim();
  if (kind !== "prose") {
    text = text.replace(/\s*\n\s*/g, " ").trim();
    if (text.endsWith(".") || text.endsWith("。")) text = text.slice(0, -1).trim();
  }
  if (!text) return "";
  if (before) {
    const last = before[before.length - 1]!;
    if (!/\s/.test(last) && last !== "(" && last !== "[" && last !== "{") text = ` ${text}`;
  }
  return text;
}
