/**
 * The dictation setup panel (docs/plans/agetor-whisper.md §4.5, §7.3): the
 * two models with their size, a plain description and licence, and what each
 * one needs from the user. `DictationProvider` opens it when the first click
 * finds no usable model (`requestDictationSetup`), and T9's Settings section
 * can open it or reuse `DictationModelRow`.
 *
 * Nothing downloads until the Download button is pressed (`startModelDownload`
 * is only called from that button), and closing the panel never cancels a
 * download: progress keeps arriving through the `dictation_model` events and
 * the next open shows it. The panel is a repo `Dialog` portaled to
 * `document.body`; it has no popover of its own, so Escape closes it.
 *
 * Exports: DictationSetup, DictationModelList, DictationModelRow, dictationErrorText,
 * modelView, modelToAdopt, useAdoptReadyModel, formatModelBytes, DICTATION_LANGUAGE_NOTE.
 */
import * as React from "react";
import { createPortal } from "react-dom";
import { Check, Loader2 } from "lucide-react";
import {
  DICTATION_MODELS,
  type DictationErrorCode,
  type DictationModel,
  type DictationModelId,
  type DictationStatus,
} from "../../../shared/dictation.ts";
import { ApiError, dictationErrorCodeFrom } from "../../lib/api";
import {
  cancelModelDownload,
  dictationApi,
  refreshStatus,
  removeModel,
  startModelDownload,
  updateDictationSettings,
  useDictation,
  type ModelProgress,
} from "../../lib/dictation/store.ts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Notice } from "@/components/ui/notice";
import { cn } from "@/lib/utils";

export const DICTATION_LANGUAGE_NOTE =
  "Dictation understands about 99 languages and detects which one you speak. Arabic and Hindi are weaker than the rest: expect more mistakes there.";

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** `574 MB`, `190 MB`: decimal, like the catalog's own text. */
export function formatModelBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

/** The download started but choosing the model failed: told apart from a failed download so the text says which. */
class SwitchFailed extends Error {}

/** The user-facing text for a failed download or model change. */
export function dictationErrorText(code: DictationErrorCode | null | undefined): string {
  switch (code) {
    case "no-space":
      return "Not enough free disk space";
    case "network":
      return "Couldn't reach Hugging Face. Try again.";
    case "model-mismatch":
      return "The download didn't match its checksum and was removed.";
    case "helper-missing":
      return "Dictation isn't included in this build.";
    case "busy":
      return "Dictation is busy. Try again in a moment.";
    default:
      return "Couldn't download the model. Try again.";
  }
}

export interface ModelView {
  state: "absent" | "partial" | "downloading" | "verifying" | "ready";
  receivedBytes: number;
  totalBytes: number;
  /** The failure of the last download of this model, if it failed. */
  error: DictationErrorCode | null;
}

/** One model as the panel draws it: the status row, overlaid by the live download progress. */
export function modelView(
  model: DictationModel,
  status: DictationStatus | null,
  progress: ModelProgress | undefined,
): ModelView {
  const row = status?.models.find((m) => m.id === model.id);
  let state: ModelView["state"] = row?.state ?? "absent";
  let receivedBytes = row?.receivedBytes ?? 0;
  // Only what is in flight overlays the row. A `ready` event says nothing the row does not: the file can be gone by
  // the time the panel opens (removed, a failed check), and the server's status is the one that knows (R-S17).
  if (progress && (progress.phase === "downloading" || progress.phase === "verifying")) {
    state = progress.phase;
    if (progress.phase === "downloading") receivedBytes = progress.receivedBytes;
  }
  const failed = progress?.phase === "failed" && state !== "downloading" && state !== "verifying" && state !== "ready";
  return {
    state,
    receivedBytes,
    totalBytes: progress?.totalBytes && progress.totalBytes > 0 ? progress.totalBytes : model.bytes,
    error: failed ? (progress?.error ?? "internal") : null,
  };
}

/**
 * The model dictation should switch to because the one it uses will never work, or null to leave the choice alone.
 *
 * Dictation uses `settings.model`. When that model is neither on disk nor on its way (absent or paused: a cancelled or
 * failed download, a removed file, the default of a user who downloaded the other one) while another model is ready,
 * the ready one is the answer (R2-S4). A chosen model that is ready, downloading or verifying is an explicit choice and
 * is never replaced, and neither is a chosen id the catalog doesn't know (unknown, not "no"). With two ready models the
 * first in catalog order wins: that is the larger, recommended one, and the app records no "most recently finished".
 */
export function modelToAdopt(status: DictationStatus, downloads: Record<string, ModelProgress | undefined>): DictationModelId | null {
  const chosen = DICTATION_MODELS.find((m) => m.id === status.settings.model);
  if (!chosen) return null;
  const chosenState = modelView(chosen, status, downloads[chosen.id]).state;
  if (chosenState === "ready" || chosenState === "downloading" || chosenState === "verifying") return null;
  const ready = DICTATION_MODELS.find((m) => m.id !== chosen.id && modelView(m, status, downloads[m.id]).state === "ready");
  return ready?.id ?? null;
}

/** The model being switched to by `useAdoptReadyModel`, so two mounted surfaces (the setup panel over Settings) send one PUT. */
let adopting: DictationModelId | null = null;

/**
 * Keeps dictation on a model that works once downloads end (R2-S4): Download Light, then Best accuracy, then cancel
 * Light left the setting on Light while Best sat "Ready". Runs on every status the surface sees, so a download that
 * ended while the panel was closed is settled the next time it opens. A switch that fails is not retried until the
 * status changes again; "Use this model" stays available.
 */
export function useAdoptReadyModel(): void {
  const { status, downloads } = useDictation();
  const target = status ? modelToAdopt(status, downloads) : null;
  const chosen = status?.settings.model;
  React.useEffect(() => {
    if (!target || adopting) return;
    adopting = target;
    updateDictationSettings({ model: target })
      .catch(() => undefined)
      .finally(() => {
        adopting = null;
      });
  }, [target, chosen]);
}

/** Both models' cards, in catalog order. Every surface that lists them (the setup panel, Settings) renders this one list. */
export function DictationModelList(): React.ReactElement {
  useAdoptReadyModel();
  return (
    <>
      {DICTATION_MODELS.map((m) => (
        <DictationModelRow key={m.id} modelId={m.id} />
      ))}
    </>
  );
}

/** The catalog text is "Name (size): description". */
function splitLabel(model: DictationModel): { name: string; description: string } {
  const m = /^(.*?) \([^)]*\): (.*)$/.exec(model.label);
  if (!m) return { name: model.label, description: "" };
  const description = m[2]!;
  return { name: m[1]!, description: description.charAt(0).toUpperCase() + description.slice(1) };
}

/** The server's code from any `ApiError` (the model calls reject with one; `DictationApiError` is a subclass), else `internal`. */
function errorCodeOf(e: unknown): DictationErrorCode {
  return (e instanceof ApiError ? dictationErrorCodeFrom(e) : null) ?? "internal";
}

// ---------------------------------------------------------------------------
// One model
// ---------------------------------------------------------------------------

/**
 * A model's card: size, description, licence, and the button its state needs
 * (Download, Resume, progress with Cancel, Verifying, Use this model, Remove).
 * Reads and writes the dictation store; the caller passes only the id.
 */
export function DictationModelRow({ modelId }: { modelId: DictationModelId }): React.ReactElement | null {
  const snap = useDictation();
  const model = DICTATION_MODELS.find((m) => m.id === modelId);
  const [pending, setPending] = React.useState(false);
  const [localError, setLocalError] = React.useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = React.useState(false);
  const viewState = model ? modelView(model, snap.status, snap.downloads[modelId]).state : "absent";
  // A question about a file that is no longer in the state it was asked about (a download resumed in another window, the model removed) is dropped.
  React.useEffect(() => {
    setConfirmRemove(false);
  }, [viewState]);
  if (!model) return null;

  const { status } = snap;
  const view = modelView(model, status, snap.downloads[modelId]);
  const inUse = status?.settings.model === modelId;
  const helperMissing = status?.helper === "missing";
  const { name, description } = splitLabel(model);
  const recommended = DICTATION_MODELS[0]?.id === modelId;
  const percent = view.totalBytes > 0 ? Math.min(100, Math.round((view.receivedBytes / view.totalBytes) * 100)) : 0;

  const run = async (fn: () => Promise<unknown>, fail: (e: unknown) => string): Promise<void> => {
    setPending(true);
    setLocalError(null);
    try {
      await fn();
    } catch (e) {
      setLocalError(fail(e));
    } finally {
      setPending(false);
    }
  };
  // The model dictation will use is neither on disk nor on its way: pressing Download on the other one is choosing it
  // (a new user who downloads Light and finds "Set up dictation" again after "Ready" is the bug this prevents; R-M7).
  const chosenId = status?.settings.model;
  const chosenModel = DICTATION_MODELS.find((m) => m.id === chosenId);
  const chosenState = chosenModel ? modelView(chosenModel, status, snap.downloads[chosenModel.id]).state : "ready";
  const choosesOnDownload =
    !!status && chosenId !== undefined && chosenId !== modelId && chosenState !== "ready" && chosenState !== "downloading" && chosenState !== "verifying";
  const onDownload = (): void => {
    void run(
      async () => {
        await startModelDownload(modelId);
        // After the start: a download that could not start must not have changed what dictation uses. Only the model: the PUT is a patch.
        if (choosesOnDownload) {
          try {
            await updateDictationSettings({ model: modelId });
          } catch {
            throw new SwitchFailed();
          }
        }
      },
      (e) => (e instanceof SwitchFailed ? "The download started, but switching to this model failed." : dictationErrorText(errorCodeOf(e))),
    );
  };
  const onCancel = (): void => {
    void run(() => cancelModelDownload(modelId), () => "Couldn't cancel the download.");
  };
  const onUse = (): void => {
    // Only the model: the PUT is a patch, so a words edit made elsewhere is not overwritten by a cached copy.
    void run(() => updateDictationSettings({ model: modelId }), () => "Couldn't switch the model.");
  };
  const onRemove = (): void => {
    setConfirmRemove(false);
    void run(() => removeModel(modelId), () => "Couldn't remove the model.");
  };

  const errorText = localError ?? (view.error ? dictationErrorText(view.error) : null);
  const busy = view.state === "downloading" || view.state === "verifying";

  return (
    <div
      data-testid={`dictation-model-${modelId}`}
      data-state={view.state}
      className="rounded-md border border-border bg-card p-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-48">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-sm font-medium">{name}</span>
            <span className="text-2xs text-muted-foreground">{formatModelBytes(model.bytes)}</span>
            {recommended ? (
              <span className="rounded-full bg-success/10 px-2 py-0.5 text-3xs font-medium text-success">Recommended</span>
            ) : null}
            {inUse && view.state === "ready" ? (
              <span
                data-testid={`dictation-inuse-${modelId}`}
                className="rounded-full bg-muted px-2 py-0.5 text-3xs font-medium text-muted-foreground"
              >
                In use
              </span>
            ) : null}
          </div>
          {description ? <p className="mt-0.5 text-xs text-muted-foreground">{description}</p> : null}
          <p className="mt-0.5 text-2xs text-muted-foreground">Licence: {model.licence}</p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {view.state === "absent" ? (
            <Button
              size="sm"
              data-testid={`dictation-download-${modelId}`}
              disabled={pending || helperMissing}
              onClick={onDownload}
            >
              Download
            </Button>
          ) : null}
          {view.state === "partial" ? (
            confirmRemove ? (
              <>
                <span className="text-2xs text-muted-foreground">Discard {formatModelBytes(view.receivedBytes)} already downloaded?</span>
                <Button size="sm" variant="destructive" data-testid={`dictation-remove-confirm-${modelId}`} disabled={pending} onClick={onRemove}>
                  Discard
                </Button>
                <Button size="sm" variant="ghost" data-testid={`dictation-remove-keep-${modelId}`} onClick={() => setConfirmRemove(false)}>
                  Keep
                </Button>
              </>
            ) : (
              <>
                <Button size="sm" data-testid={`dictation-download-${modelId}`} disabled={pending || helperMissing} onClick={onDownload}>
                  Resume download
                </Button>
                <Button size="sm" variant="ghost" data-testid={`dictation-remove-${modelId}`} disabled={pending} onClick={() => setConfirmRemove(true)}>
                  Discard
                </Button>
              </>
            )
          ) : null}
          {busy ? (
            <Button size="sm" variant="outline" data-testid={`dictation-cancel-${modelId}`} disabled={pending} onClick={onCancel}>
              Cancel
            </Button>
          ) : null}
          {view.state === "ready" ? (
            confirmRemove ? (
              <>
                <span className="text-2xs text-muted-foreground">Remove {formatModelBytes(model.bytes)}?</span>
                <Button size="sm" variant="destructive" data-testid={`dictation-remove-confirm-${modelId}`} disabled={pending} onClick={onRemove}>
                  Remove
                </Button>
                <Button size="sm" variant="ghost" data-testid={`dictation-remove-keep-${modelId}`} onClick={() => setConfirmRemove(false)}>
                  Keep
                </Button>
              </>
            ) : (
              <>
                {!inUse ? (
                  <Button size="sm" data-testid={`dictation-use-${modelId}`} disabled={pending} onClick={onUse}>
                    Use this model
                  </Button>
                ) : null}
                <Button size="sm" variant="ghost" data-testid={`dictation-remove-${modelId}`} disabled={pending} onClick={() => setConfirmRemove(true)}>
                  Remove
                </Button>
              </>
            )
          ) : null}
        </div>
      </div>

      {view.state === "downloading" ? (
        <div className="mt-3 space-y-1">
          <div
            role="progressbar"
            aria-label={`Downloading ${name}`}
            aria-valuemin={0}
            aria-valuemax={view.totalBytes}
            aria-valuenow={Math.min(view.receivedBytes, view.totalBytes)}
            data-testid={`dictation-progress-${modelId}`}
            className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
          >
            <div className="h-full rounded-full bg-primary transition-[width] duration-300 motion-reduce:transition-none" style={{ width: `${percent}%` }} />
          </div>
          <p className="text-2xs tabular-nums text-muted-foreground" data-testid={`dictation-received-${modelId}`}>
            {formatModelBytes(view.receivedBytes)} of {formatModelBytes(view.totalBytes)}
          </p>
        </div>
      ) : null}
      {view.state === "verifying" ? (
        <p className="mt-3 flex items-center gap-1.5 text-xs text-muted-foreground" data-testid={`dictation-verifying-${modelId}`}>
          <Loader2 aria-hidden className="size-3.5 animate-spin motion-reduce:animate-none" />
          Verifying…
        </p>
      ) : null}
      {view.state === "partial" ? (
        <p className="mt-2 text-2xs text-muted-foreground">
          Paused at {formatModelBytes(view.receivedBytes)} of {formatModelBytes(model.bytes)}. It continues where it stopped.
        </p>
      ) : null}
      {view.state === "ready" ? (
        <p className="mt-2 flex items-center gap-1 text-2xs text-success" data-testid={`dictation-ready-${modelId}`}>
          <Check aria-hidden className="size-3" />
          Ready
        </p>
      ) : null}
      {errorText ? (
        <p role="alert" data-testid={`dictation-error-${modelId}`} className="mt-2 text-xs text-danger">
          {errorText}
        </p>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The panel
// ---------------------------------------------------------------------------

export interface DictationSetupProps {
  open: boolean;
  onClose: () => void;
}

export function DictationSetup({ open, onClose }: DictationSetupProps): React.ReactElement | null {
  if (!open || typeof document === "undefined") return null;
  return <DictationSetupDialog onClose={onClose} />;
}

/** The open panel. Split out so a closed panel holds no store subscription. */
function DictationSetupDialog({ onClose }: { onClose: () => void }): React.ReactElement {
  const snap = useDictation();
  // A fresh look every time the panel opens: a download may have finished while it was closed.
  React.useEffect(() => {
    void refreshStatus();
  }, []);

  const { status, statusFailed, statusLoading } = snap;
  const chosenReady = !!status && status.models.some((m) => m.id === status.settings.model && m.state === "ready");

  return createPortal(
    <Dialog
      open
      onClose={onClose}
      className="flex max-h-[calc(100vh-2rem)] max-w-xl flex-col p-0"
      labelledBy="dictation-setup-title"
      describedBy="dictation-setup-description"
    >
      <div data-testid="dictation-setup" className="flex min-h-0 flex-1 flex-col">
        <DialogHeader>
          <div className="min-w-0">
            <DialogTitle id="dictation-setup-title">Set up dictation</DialogTitle>
            <DialogDescription id="dictation-setup-description">
              Speak into any text field and Agetor types what you said. Choose a speech model to download.
            </DialogDescription>
          </div>
          <DialogClose onClick={onClose} />
        </DialogHeader>

        <DialogBody className="space-y-3 text-sm">
          <p className="text-xs text-muted-foreground" data-testid="dictation-privacy-note">
            The model is downloaded once from Hugging Face, and only when you press Download. After that dictation runs on
            this Mac: your audio never leaves it.
          </p>

          {status === null && !statusFailed ? (
            <p className="text-xs text-muted-foreground" data-testid="dictation-loading">
              {statusLoading ? "Loading…" : ""}
            </p>
          ) : null}
          {status === null && statusFailed ? (
            <Notice
              tone="danger"
              action={
                <Button size="sm" variant="ghost" onClick={() => void refreshStatus()}>
                  Try again
                </Button>
              }
            >
              Couldn&apos;t load the dictation status.
            </Notice>
          ) : null}
          {status?.helper === "missing" ? (
            <Notice tone="warning" data-testid="dictation-helper-missing">
              Dictation isn&apos;t included in this build.
            </Notice>
          ) : null}

          {status ? (
            <div className={cn("space-y-3")} data-testid="dictation-models">
              <DictationModelList />
            </div>
          ) : null}

          {chosenReady ? (
            <Notice tone="info" data-testid="dictation-ready-note">
              Dictation is ready. Close this panel and press the mic in a text field, or press Cmd+D.
            </Notice>
          ) : null}

          <p className="text-xs text-muted-foreground" data-testid="dictation-language-note">
            {DICTATION_LANGUAGE_NOTE}
          </p>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3">
            <p className="min-w-0 flex-1 basis-48 text-xs text-muted-foreground">
              Dictation needs microphone access. macOS asks the first time you dictate. If you said no, allow it in System
              Settings.
            </p>
            <Button
              size="sm"
              variant="outline"
              data-testid="dictation-open-mic-settings"
              onClick={() => {
                void dictationApi().openMicrophoneSettings().catch(() => {});
              }}
            >
              Open System Settings
            </Button>
          </div>
        </DialogBody>

        <DialogFooter>
          <Button variant="outline" size="sm" data-testid="dictation-setup-close" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </div>
    </Dialog>,
    document.body,
  );
}
