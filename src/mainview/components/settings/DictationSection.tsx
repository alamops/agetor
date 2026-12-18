/**
 * Settings → Dictation (docs/plans/agetor-whisper.md §4 T9): the switch that
 * shows or hides the microphone in every text field (the kill switch), the
 * two speech models (`DictationModelRow`: download, progress, cancel, remove,
 * use), the language, the expected-words list and a link to the macOS
 * microphone settings.
 *
 * Every change is a PARTIAL patch (`{enabled}`, `{model}`, `{language}`,
 * `{words}`) sent through `updateDictationSettings`, never the cached whole
 * settings, so a change made elsewhere (the setup panel's "Use this model", a
 * second window) is not overwritten by a stale copy. What the screen shows is
 * what the core stored: the answer's status replaces the cached one.
 *
 * Removing the model that is in use needs no code here: the status reloads
 * with that model absent, and the next mic press finds no usable model and
 * opens the setup panel (`controller.ts`, §7.3).
 *
 * The words box is a plain `Textarea`: it deliberately has no `dictate` prop,
 * because speaking into the vocabulary list is not wanted.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  DICTATION_LANGUAGES,
  DICTATION_MAX_WORDS,
  DICTATION_MAX_WORD_LENGTH,
  DICTATION_MODELS,
  DICTATION_SMALL_UNSUPPORTED_LANGUAGES,
  normalizeDictationSettings,
  type DictationSettings,
} from "../../../shared/dictation.ts";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Notice } from "@/components/ui/notice";
import { Picker, type PickerItem } from "@/components/ui/picker";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { DictationModelList } from "@/components/dictation/DictationSetup";
import {
  dictationApi,
  refreshStatus,
  updateDictationSettings,
  useDictation,
} from "@/lib/dictation/store";

/** The words box text for a stored list: one word or phrase per line. */
export function wordsToText(words: readonly string[]): string {
  return words.join("\n");
}

/**
 * The list the core will store for what the user typed: split into lines,
 * then the shared normalizer (control characters and runs of space collapsed,
 * cut at 60 characters, duplicates and blanks dropped, at most 100). Using the
 * same function as the core is what makes the box show what is stored.
 */
export function wordsFromText(text: string): string[] {
  return normalizeDictationSettings({ words: text.split(/\r?\n/) }).words;
}

/** The language rows for the picker: `auto` first, and no Cantonese while the light model is chosen (it doesn't have it). */
export function languageItems(model: DictationSettings["model"]): PickerItem[] {
  return DICTATION_LANGUAGES.filter(
    (l) => !(model === "small" && DICTATION_SMALL_UNSUPPORTED_LANGUAGES.includes(l.code)),
  ).map((l) => ({
    value: l.code,
    label: l.code === "auto" ? "Detect the language each time" : l.label,
    searchText: l.code,
  }));
}

/** The language the picker shows: a fixed language the light model lacks reads as automatic (the core does the same). */
export function shownLanguage(settings: Pick<DictationSettings, "model" | "language">): string {
  return settings.model === "small" && DICTATION_SMALL_UNSUPPORTED_LANGUAGES.includes(settings.language)
    ? "auto"
    : settings.language;
}

function modelName(id: DictationSettings["model"]): string {
  const m = DICTATION_MODELS.find((x) => x.id === id);
  return m ? (m.label.split(" (")[0] ?? m.label) : id;
}

export function DictationSection() {
  const snap = useDictation();
  const { status, statusFailed } = snap;
  const settings = status?.settings ?? null;
  const helperMissing = status?.helper === "missing";

  // A fresh look every time the section opens: a download may have finished, or the settings changed elsewhere.
  useEffect(() => {
    void refreshStatus();
  }, []);

  // The control being saved shows its new value at once; the answer then replaces it.
  const [pending, setPending] = useState<Partial<DictationSettings>>({});
  // An error belongs to the newest save of its setting (R5-N1): one slot per setting, plus one for the System Settings button. A
  // save clears the slots of the settings it carries and no other, and a save that is no longer the newest of a setting never
  // writes that setting's slot. The notice shows the newest message (R6-S5): the list is in the order the errors were set, and setting
  // a slot again moves it to the end, so an old "Couldn't open System Settings." never hides a later save error.
  const [errors, setErrors] = useState<ReadonlyArray<{ slot: keyof DictationSettings | "mic"; message: string }>>([]);
  const error = errors.length > 0 ? errors[errors.length - 1]!.message : null;
  const setErrorFor = (keys: ReadonlyArray<keyof DictationSettings | "mic">, message: string | null): void =>
    setErrors((prev) => {
      const next = prev.filter((e) => !keys.includes(e.slot));
      if (message !== null) for (const slot of keys) next.push({ slot, message });
      return next;
    });
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Saves run one after another, in the order they were asked for, and nothing is disabled while one runs: a click made
  // during a save (the switch, the language, another blur) is queued, not swallowed by a control that went grey, and an
  // older answer can never land after a newer one (R-S16).
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  /** The newest save of each setting: its `pending` value is cleared by that save and no other. */
  const latestSaveRef = useRef<Partial<Record<keyof DictationSettings, number>>>({});
  const saveCountRef = useRef(0);
  /**
   * The words list of the newest words save that has not answered yet, or null. It is what the core will hold once the
   * queue has run, so it, not the cached settings, is what a new edit is compared with (R2-S13): undoing an edit while
   * its save runs is a change from what is about to be stored, and "unchanged" from what is stored now loses it.
   */
  const wordsInFlightRef = useRef<string[] | null>(null);
  /** The newest words save's request, so closing Settings can find out whether the save it waits behind failed (R5-N1). */
  const wordsRunRef = useRef<Promise<unknown> | null>(null);
  /** `ok`: the save worked. `newest`: no newer save of any of its settings was asked for, so its answer is the one that counts. */
  const save = async (patch: Partial<DictationSettings>): Promise<{ ok: boolean; newest: boolean }> => {
    const id = ++saveCountRef.current;
    const keys = Object.keys(patch) as Array<keyof DictationSettings>;
    for (const k of keys) latestSaveRef.current[k] = id;
    if (patch.words) wordsInFlightRef.current = patch.words;
    setErrorFor(keys, null);
    setPending((p) => ({ ...p, ...patch }));
    const run = queueRef.current.then(() => updateDictationSettings(patch));
    queueRef.current = run.catch(() => undefined);
    if (patch.words) wordsRunRef.current = run;
    const newestKeys = (): Array<keyof DictationSettings> => keys.filter((k) => latestSaveRef.current[k] === id);
    try {
      await run;
      return { ok: true, newest: newestKeys().length === keys.length };
    } catch {
      const mine = newestKeys();
      if (mountedRef.current && mine.length > 0) setErrorFor(mine, "Couldn't save the setting. Try again.");
      return { ok: false, newest: mine.length === keys.length };
    } finally {
      if (latestSaveRef.current.words === id) wordsInFlightRef.current = null;
      if (mountedRef.current) {
        setPending((p) => {
          const next = { ...p };
          for (const k of keys) if (latestSaveRef.current[k] === id) delete next[k];
          return next;
        });
      }
    }
  };

  const enabled = pending.enabled ?? settings?.enabled ?? snap.enabled;
  const model = pending.model ?? settings?.model ?? "turbo";
  const language = pending.language ?? (settings ? shownLanguage(settings) : "auto");
  const languages = useMemo(() => languageItems(model), [model]);
  const languageHidden =
    !!settings && settings.language !== shownLanguage(settings) && pending.language === undefined;

  // The words box: a local draft while the user types, committed on blur. The core's list replaces the draft only
  // while the box holds nothing the core has not stored: typing the user has not saved yet (a failed save, a save still
  // running) is never overwritten, whatever status arrives (R-S16).
  const storedText = wordsToText(settings?.words ?? []);
  const [draft, setDraft] = useState(storedText);
  const focusedRef = useRef(false);
  const dirtyRef = useRef(false);
  /** The last save of the words failed: the box holds text the core does not have, and says so with a retry. */
  const [wordsFailed, setWordsFailed] = useState(false);
  useEffect(() => {
    if (!focusedRef.current && !dirtyRef.current) setDraft(storedText);
  }, [storedText]);
  const draftWords = useMemo(() => wordsFromText(draft), [draft]);

  // WebKit may not fire `blur` when the dialog closes around a focused box, so
  // the words typed so far would be lost. The refs below let the unmount
  // cleanup commit them; the module-level `updateDictationSettings` outlives
  // this component, and the save queue (`queueRef`) is a ref, so it is still
  // there to order this write behind one that is running. A blur that did fire
  // cleared `focusedRef`, so this never writes twice.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  useEffect(
    () => () => {
      if (!focusedRef.current && !dirtyRef.current) return;
      const stored = settingsRef.current;
      if (!stored) return;
      const next = wordsFromText(draftRef.current);
      const send = (): void => {
        queueRef.current = queueRef.current
          .then(() => updateDictationSettings({ words: next }))
          .then(() => undefined, () => undefined);
      };
      // What the core will hold once the running save lands, not what it holds now (R2-S13).
      const inFlight = wordsInFlightRef.current;
      if (inFlight !== null && wordsToText(inFlight) === wordsToText(next)) {
        // The same words are on their way. That save may still fail, and nobody is left to see it: when it does, they go once more.
        wordsRunRef.current?.then(undefined, send);
        return;
      }
      if (wordsToText(inFlight ?? stored.words) === wordsToText(next)) return;
      send();
    },
    [],
  );

  /**
   * Store the typed words. `windowBlur` is a blur that left the window with the box still the focused field (Cmd+Tab):
   * the words are saved, but the box is not rewritten under a caret the user will come back to. The box shows what was
   * stored (trimmed, deduplicated, cut) only after a save that worked, or when nothing needed saving; a failed save keeps
   * the typed text, shows the error, and the next blur or the retry button sends it again.
   */
  const commitWords = async (windowBlur: boolean): Promise<void> => {
    if (!windowBlur) focusedRef.current = false;
    // Without the stored list there is nothing to compare with: unknown, not "unchanged". Keep the draft. The list
    // compared with is the one a running save will store, when there is one (`wordsInFlightRef`).
    if (!settings) return;
    const sent = draft;
    const next = wordsFromText(sent);
    const text = wordsToText(next);
    if (wordsToText(wordsInFlightRef.current ?? settings.words) === text) {
      // The words match what the core holds, or what a save still running will store. In the second case that save has not
      // answered: it may yet fail, so the box stays "dirty" and closing Settings watches that save and sends the words again if it
      // fails (R4-N2, R5-N1). Only the save's own success (below) or a match with the stored list clears it.
      if (wordsInFlightRef.current === null) {
        dirtyRef.current = false;
        // Back at the stored words after a failed save: nothing is wrong any more, so the words' own failed-save message goes
        // too. A message that belongs to another setting stays (R5-N1).
        if (wordsFailed) setErrorFor(["words"], null);
        setWordsFailed(false);
      }
      if (!windowBlur) setDraft(text);
      return;
    }
    const { ok, newest } = await save({ words: next });
    if (!mountedRef.current) return;
    // An older save's answer says nothing about the box once a newer save of the words was asked for: that one decides.
    if (newest) setWordsFailed(!ok);
    if (!ok) return;
    // Only if the user has not typed on since: what is in the box now is theirs.
    if (draftRef.current !== sent) return;
    dirtyRef.current = false;
    if (!windowBlur && !focusedRef.current) setDraft(text);
  };

  const openMicSettings = (): void => {
    // A press starts over: the message of an earlier failed press goes, whatever this one does (R6-S5).
    setErrorFor(["mic"], null);
    void dictationApi()
      .openMicrophoneSettings()
      .catch(() => {
        if (mountedRef.current) setErrorFor(["mic"], "Couldn't open System Settings.");
      });
  };

  const controlsOff = !settings;

  return (
    <div data-testid="settings-dictation" className="space-y-4 pt-3 text-sm">
      <p className="text-xs text-muted-foreground" data-testid="dictation-settings-privacy">
        Speak into a text field and Agetor types what you said. Your audio stays in memory on this Mac and is never
        saved or sent anywhere. The speech model is downloaded once from Hugging Face, only when you press Download.
      </p>

      {!status && !statusFailed ? (
        <p className="text-xs text-muted-foreground" data-testid="dictation-settings-loading">
          Loading…
        </p>
      ) : null}
      {!status && statusFailed ? (
        <Notice
          tone="danger"
          action={
            <Button size="sm" variant="ghost" onClick={() => void refreshStatus()}>
              Try again
            </Button>
          }
        >
          Couldn&apos;t load the dictation settings.
        </Notice>
      ) : null}
      {helperMissing ? (
        <Notice tone="warning" data-testid="dictation-settings-helper-missing">
          Dictation isn&apos;t included in this build.
        </Notice>
      ) : null}
      {error ? (
        <Notice tone="danger" data-testid="dictation-settings-error">
          {error}
        </Notice>
      ) : null}

      <section className="space-y-1" aria-label="Microphone button">
        <div className="flex items-center justify-between gap-4">
          <label htmlFor="dictation-enabled" className="text-xs font-medium text-muted-foreground">
            Show the microphone in text fields
          </label>
          <Switch
            id="dictation-enabled"
            data-testid="dictation-enabled"
            checked={enabled}
            disabled={controlsOff}
            aria-describedby="dictation-enabled-description"
            onCheckedChange={(next) => void save({ enabled: next })}
          />
        </div>
        <FieldDescription id="dictation-enabled-description">
          Turn this off to hide the microphone button in every text field and switch dictation off, including the Cmd+D
          and Space shortcuts. Nothing is deleted: your model and words stay.
        </FieldDescription>
      </section>

      <section className="space-y-2" aria-label="Speech model" data-testid="dictation-settings-models">
        <h3 className="text-xs font-medium text-muted-foreground">Speech model</h3>
        <p className="text-2xs text-muted-foreground" data-testid="dictation-chosen-note">
          {settings
            ? status?.models.find((m) => m.id === settings.model)?.state === "ready"
              ? `Dictation uses ${modelName(model)}.`
              : `Dictation will use ${modelName(model)}. Download it to start dictating.`
            : null}
        </p>
        {status ? (
          <div className="space-y-3">
            <DictationModelList />
          </div>
        ) : null}
      </section>

      <Field controlId="dictation-language">
        <FieldLabel>Language</FieldLabel>
        <Picker
          id="dictation-language"
          testId="dictation-language"
          value={language}
          items={languages}
          searchable
          disabled={controlsOff}
          aria-describedby="dictation-language-description"
          onChange={(code) => {
            if (code !== language) void save({ language: code });
          }}
        />
        <FieldDescription>
          {languageHidden
            ? `${modelName("small")} doesn't have Cantonese, so Agetor detects the language instead. Switch to ${modelName("turbo")} to use it.`
            : "Detecting the language each time reads your first seconds of speech. Choose one language if detection gets it wrong. Arabic and Hindi are weaker than the rest."}
        </FieldDescription>
      </Field>

      <Field controlId="dictation-words">
        <FieldLabel>Expected words</FieldLabel>
        <Textarea
          id="dictation-words"
          data-testid="dictation-words"
          rows={6}
          value={draft}
          disabled={controlsOff}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          placeholder={"One word or phrase per line, for example\nKubernetes\nPaulo Henrique"}
          aria-describedby="dictation-words-description"
          className="resize-y font-mono text-xs"
          onFocus={() => {
            focusedRef.current = true;
          }}
          onChange={(e) => {
            dirtyRef.current = true;
            setDraft(e.target.value);
          }}
          onBlur={(e) => {
            // A blur that leaves the window leaves the box as `document.activeElement`.
            const windowBlur = typeof document !== "undefined" && document.activeElement === e.currentTarget;
            void commitWords(windowBlur);
          }}
        />
        <p id="dictation-words-description" className="text-2xs text-muted-foreground">
          Names and terms you say that a speech model tends to misspell, one per line. They help the model spell them as
          written. Agetor already knows common developer words and your project&apos;s repository, branch and file names.
          Up to {DICTATION_MAX_WORDS} entries of {DICTATION_MAX_WORD_LENGTH} characters each; blank lines and repeats are
          dropped. Saved when you leave the box.
        </p>
        <p
          className="text-2xs tabular-nums text-muted-foreground"
          data-testid="dictation-words-count"
          aria-live="polite"
        >
          {draftWords.length} of {DICTATION_MAX_WORDS} words{pending.words ? " · Saving…" : ""}
        </p>
        {wordsFailed && pending.words === undefined ? (
          <Button size="sm" variant="outline" data-testid="dictation-words-retry" onClick={() => void commitWords(false)}>
            Save the words again
          </Button>
        ) : null}
      </Field>

      <section
        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3"
        aria-label="Microphone access"
      >
        <p className="min-w-0 flex-1 basis-48 text-xs text-muted-foreground">
          Dictation needs microphone access. macOS asks the first time you dictate. If you said no, allow Agetor in System
          Settings.
        </p>
        <Button
          size="sm"
          variant="outline"
          data-testid="dictation-settings-open-mic-settings"
          onClick={openMicSettings}
        >
          Open microphone settings
        </Button>
      </section>
    </div>
  );
}
