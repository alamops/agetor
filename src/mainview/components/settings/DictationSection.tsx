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
import { DictationModelRow } from "@/components/dictation/DictationSetup";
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
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const save = async (patch: Partial<DictationSettings>): Promise<boolean> => {
    setSaving(true);
    setError(null);
    setPending(patch);
    try {
      await updateDictationSettings(patch);
      return true;
    } catch {
      if (mountedRef.current) setError("Couldn't save the setting. Try again.");
      return false;
    } finally {
      if (mountedRef.current) {
        setSaving(false);
        setPending({});
      }
    }
  };

  const enabled = pending.enabled ?? settings?.enabled ?? snap.enabled;
  const model = pending.model ?? settings?.model ?? "turbo";
  const language = pending.language ?? (settings ? shownLanguage(settings) : "auto");
  const languages = useMemo(() => languageItems(model), [model]);
  const languageHidden =
    !!settings && settings.language !== shownLanguage(settings) && pending.language === undefined;

  // The words box: a local draft while the user types, committed on blur.
  const storedText = wordsToText(pending.words ?? settings?.words ?? []);
  const [draft, setDraft] = useState(storedText);
  const focusedRef = useRef(false);
  useEffect(() => {
    if (!focusedRef.current) setDraft(storedText);
  }, [storedText]);
  const draftWords = useMemo(() => wordsFromText(draft), [draft]);

  // WebKit may not fire `blur` when the dialog closes around a focused box, so
  // the words typed so far would be lost. The refs below let the unmount
  // cleanup commit them; the module-level `updateDictationSettings` outlives
  // this component. A blur that did fire cleared `focusedRef`, so this never
  // writes twice.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  useEffect(
    () => () => {
      if (!focusedRef.current) return;
      const stored = settingsRef.current;
      if (!stored) return;
      const next = wordsFromText(draftRef.current);
      if (wordsToText(stored.words) === wordsToText(next)) return;
      void updateDictationSettings({ words: next }).catch(() => {});
    },
    [],
  );

  const commitWords = async (): Promise<void> => {
    focusedRef.current = false;
    const next = wordsFromText(draft);
    const text = wordsToText(next);
    const same = !!settings && wordsToText(settings.words) === text;
    // Show what will be stored (trimmed, deduped, cut) right away, whether or not it needs a write.
    setDraft(text);
    if (same || !settings) return;
    const ok = await save({ words: next });
    if (!ok && mountedRef.current) setDraft(wordsToText(settings.words));
  };

  const openMicSettings = (): void => {
    void dictationApi()
      .openMicrophoneSettings()
      .catch(() => {
        if (mountedRef.current) setError("Couldn't open System Settings.");
      });
  };

  const controlsOff = !settings || saving;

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
          shortcut. Nothing is deleted: your model and words stay.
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
            {DICTATION_MODELS.map((m) => (
              <DictationModelRow key={m.id} modelId={m.id} />
            ))}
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
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => void commitWords()}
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
          {draftWords.length} of {DICTATION_MAX_WORDS} words{saving && pending.words ? " · Saving…" : ""}
        </p>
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
