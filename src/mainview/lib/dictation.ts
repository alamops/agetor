/**
 * Dictation for the chat composers (docs/architecture/home-page.md,
 * "Dictation"): the webview's Web Speech API (`SpeechRecognition`, which
 * WebKit names `webkitSpeechRecognition`). Recognition runs in the webview,
 * through macOS speech recognition, and the transcript only ever lands in the
 * composer: nothing is sent until the user presses Send.
 *
 * The app bundle must declare NSMicrophoneUsageDescription and
 * NSSpeechRecognitionUsageDescription (`build.mac.entitlements` in
 * electrobun.config.ts): macOS terminates an app that touches the microphone
 * without them. Where the API is missing, the button points at macOS's own
 * Dictation, which works in any text field.
 */
import { useCallback, useEffect, useRef, useState } from "react";

/** The slice of `SpeechRecognition` this module uses. */
interface Recognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((e: RecognitionResultEvent) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

interface RecognitionResultEvent {
  resultIndex: number;
  results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>;
}

type RecognitionCtor = new () => Recognition;

/** The webview's speech recognition constructor, or null where there is none. */
export function recognitionCtor(win: unknown = globalThis): RecognitionCtor | null {
  const w = win as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor } | null;
  return w?.SpeechRecognition ?? w?.webkitSpeechRecognition ?? null;
}

/** Hint shown where the webview has no speech API. */
export const SYSTEM_DICTATION_HINT =
  "Dictation isn't available in this view. Use macOS Dictation instead: press the Fn (🌐) key twice, or choose Edit → Start Dictation.";

/**
 * Append dictated text to what's already typed: one space between them unless
 * the text is empty or already ends in whitespace. Blank dictation changes
 * nothing.
 */
export function appendDictation(current: string, dictated: string): string {
  const text = dictated.trim();
  if (!text) return current;
  if (current.length === 0 || /\s$/.test(current)) return current + text;
  return `${current} ${text}`;
}

/**
 * A readable message for a recognition error code, or null for one that is
 * not worth telling the user about (silence, a stop the user asked for).
 */
export function dictationErrorMessage(code: string): string | null {
  switch (code) {
    case "no-speech":
    case "aborted":
      return null;
    case "not-allowed":
    case "service-not-allowed":
      return "Dictation needs microphone and speech recognition access. Allow it in System Settings → Privacy & Security, then try again.";
    case "audio-capture":
      return "No microphone was found.";
    case "network":
      return "The speech recognition service couldn't be reached.";
    case "language-not-supported":
      return "Dictation doesn't support this language.";
    default:
      return `Dictation stopped (${code}).`;
  }
}

export interface Dictation {
  supported: boolean;
  listening: boolean;
  /** Words heard so far that aren't final yet. */
  interim: string;
  error: string | null;
  start: () => void;
  stop: () => void;
  toggle: () => void;
}

/**
 * Speech-to-text for one composer. `onText` receives each final phrase; the
 * caller appends it (see `appendDictation`). Recognition stops on unmount.
 */
export function useDictation(onText: (text: string) => void, opts: { lang?: string } = {}): Dictation {
  const [supported] = useState(() => recognitionCtor() !== null);
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState("");
  const [error, setError] = useState<string | null>(null);
  const recRef = useRef<Recognition | null>(null);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  const stop = useCallback(() => {
    recRef.current?.stop();
  }, []);

  const start = useCallback(() => {
    const Ctor = recognitionCtor();
    if (!Ctor || recRef.current) return;
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = opts.lang ?? (typeof navigator !== "undefined" ? navigator.language : "en-US");
    rec.onresult = (e) => {
      let pending = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const result = e.results[i]!;
        const transcript = result[0]?.transcript ?? "";
        if (result.isFinal) onTextRef.current(transcript);
        else pending += transcript;
      }
      setInterim(pending.trim());
    };
    rec.onerror = (e) => {
      const message = dictationErrorMessage(e.error);
      if (message) setError(message);
    };
    rec.onend = () => {
      recRef.current = null;
      setListening(false);
      setInterim("");
    };
    try {
      rec.start();
      recRef.current = rec;
      setError(null);
      setListening(true);
    } catch (e) {
      setError(`Dictation couldn't start: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, [opts.lang]);

  const toggle = useCallback(() => {
    if (recRef.current) stop();
    else start();
  }, [start, stop]);

  useEffect(
    () => () => {
      const rec = recRef.current;
      recRef.current = null;
      if (rec) {
        rec.onend = null;
        rec.onresult = null;
        rec.onerror = null;
        rec.abort();
      }
    },
    [],
  );

  return { supported, listening, interim, error, start, stop, toggle };
}
