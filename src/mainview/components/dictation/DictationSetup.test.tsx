// The setup panel's model cards (docs/plans/agetor-whisper.md §4.5, §7.3): what each
// state shows, which button it offers, and that rendering a card never downloads
// anything. Static markup per store state; there is no DOM in `bun test`.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DICTATION_MODELS, type DictationErrorCode, type DictationStatus } from "../../../shared/dictation.ts";
import {
  __resetDictationStoreForTests,
  __setDictationApiForTests,
  applyDictationModelEvent,
  refreshStatus,
  type DictationApi,
  type ModelProgress,
} from "../../lib/dictation/store.ts";
import {
  DICTATION_LANGUAGE_NOTE,
  DictationModelRow,
  DictationSetup,
  dictationErrorText,
  formatModelBytes,
  modelView,
} from "./DictationSetup.tsx";

const h = renderToStaticMarkup;
const turbo = DICTATION_MODELS[0]!;
const small = DICTATION_MODELS[1]!;

type State = DictationStatus["models"][number]["state"];

function status(t: State, s: State, over: Partial<DictationStatus> = {}, model: "turbo" | "small" = "turbo", receivedTurbo = 0): DictationStatus {
  return {
    helper: "ok",
    settings: { enabled: true, model, language: "auto", words: [] },
    models: [
      { id: "turbo", state: t, receivedBytes: receivedTurbo },
      { id: "small", state: s, receivedBytes: 0 },
    ],
    ...over,
  };
}

let calls: string[];

async function load(st: DictationStatus): Promise<void> {
  const api = {
    getDictation: async () => st,
    startDictationModelDownload: async () => void calls.push("download"),
    cancelDictationModelDownload: async () => void calls.push("cancel"),
    removeDictationModel: async () => void calls.push("remove"),
    putDictationSettings: async () => st,
  };
  __setDictationApiForTests(api as unknown as DictationApi);
  await refreshStatus();
}

beforeEach(() => {
  calls = [];
  __resetDictationStoreForTests();
});
afterEach(() => {
  __setDictationApiForTests(null);
  __resetDictationStoreForTests();
});

describe("formatModelBytes", () => {
  test("decimal megabytes, like the catalog's own text", () => {
    expect(formatModelBytes(turbo.bytes)).toBe("574 MB");
    expect(formatModelBytes(small.bytes)).toBe("190 MB");
    expect(formatModelBytes(1_000_000)).toBe("1 MB");
    expect(formatModelBytes(999_499)).toBe("999 KB");
  });
  test("gigabytes with two decimals, kilobytes, and junk as zero", () => {
    expect(formatModelBytes(1.5e9)).toBe("1.50 GB");
    expect(formatModelBytes(2_500)).toBe("3 KB");
    expect(formatModelBytes(10)).toBe("1 KB");
    expect(formatModelBytes(0)).toBe("0 MB");
    expect(formatModelBytes(-5)).toBe("0 MB");
    expect(formatModelBytes(Number.NaN)).toBe("0 MB");
    expect(formatModelBytes(Number.POSITIVE_INFINITY)).toBe("0 MB");
  });
});

describe("dictationErrorText", () => {
  test("a plain sentence for each code a download or a model change can fail with", () => {
    expect(dictationErrorText("no-space")).toBe("Not enough free disk space");
    expect(dictationErrorText("network")).toBe("Couldn't reach Hugging Face. Try again.");
    expect(dictationErrorText("model-mismatch")).toBe("The download didn't match its checksum and was removed.");
    expect(dictationErrorText("helper-missing")).toBe("Dictation isn't included in this build.");
    expect(dictationErrorText("busy")).toBe("Dictation is busy. Try again in a moment.");
  });
  test("anything else, or nothing, is the generic sentence", () => {
    for (const code of ["internal", "timeout", "cancelled", "bad-request", "model-missing", "helper-crashed", "too-long"] as DictationErrorCode[]) {
      expect(dictationErrorText(code)).toBe("Couldn't download the model. Try again.");
    }
    expect(dictationErrorText(null)).toBe("Couldn't download the model. Try again.");
    expect(dictationErrorText(undefined)).toBe("Couldn't download the model. Try again.");
  });
});

describe("modelView: the server row overlaid by live progress", () => {
  const progress = (phase: ModelProgress["phase"], receivedBytes = 100, totalBytes = 1000, error?: DictationErrorCode): ModelProgress => ({
    phase,
    receivedBytes,
    totalBytes,
    ...(error ? { error } : {}),
  });

  test("no status at all is an absent model of the catalog's size", () => {
    expect(modelView(turbo, null, undefined)).toEqual({ state: "absent", receivedBytes: 0, totalBytes: turbo.bytes, error: null });
  });

  test("a model the status does not list is absent", () => {
    const st = { ...status("ready", "ready"), models: [] };
    expect(modelView(turbo, st, undefined).state).toBe("absent");
  });

  test("the server row decides when there is no progress", () => {
    expect(modelView(turbo, status("partial", "absent", {}, "turbo", 400), undefined)).toMatchObject({ state: "partial", receivedBytes: 400 });
  });

  test("a downloading, verifying or ready event overrides the row; only downloading takes its byte count", () => {
    const st = status("absent", "absent");
    expect(modelView(turbo, st, progress("downloading", 250, 1000))).toMatchObject({ state: "downloading", receivedBytes: 250, totalBytes: 1000 });
    expect(modelView(turbo, st, progress("verifying", 1000, 1000))).toMatchObject({ state: "verifying", receivedBytes: 0 });
    expect(modelView(turbo, st, progress("ready", 1000, 1000))).toMatchObject({ state: "ready" });
  });

  test("the total from an event wins over the catalog only when it is positive", () => {
    const st = status("absent", "absent");
    expect(modelView(turbo, st, progress("downloading", 5, 0)).totalBytes).toBe(turbo.bytes);
    expect(modelView(turbo, st, progress("downloading", 5, 2000)).totalBytes).toBe(2000);
  });

  test("a failed event shows its error on an absent or partial model, and is silent once the row says otherwise", () => {
    expect(modelView(turbo, status("absent", "absent"), progress("failed", 0, 0, "no-space"))).toMatchObject({ state: "absent", error: "no-space" });
    expect(modelView(turbo, status("partial", "absent"), progress("failed", 0, 0, "network")).error).toBe("network");
    expect(modelView(turbo, status("ready", "absent"), progress("failed", 0, 0, "network")).error).toBeNull();
    expect(modelView(turbo, status("downloading", "absent"), progress("failed", 0, 0, "network")).error).toBeNull();
  });

  test("a failed event with no code is an internal error", () => {
    expect(modelView(turbo, status("absent", "absent"), progress("failed")).error).toBe("internal");
  });

  test("cancelled and removed events leave the row as it is", () => {
    const st = status("partial", "absent", {}, "turbo", 300);
    expect(modelView(turbo, st, progress("cancelled"))).toMatchObject({ state: "partial", receivedBytes: 300, error: null });
    expect(modelView(turbo, st, progress("removed"))).toMatchObject({ state: "partial", error: null });
  });
});

describe("a model card", () => {
  test("absent: size, plain description, licence, Recommended on the first only, and a Download button", async () => {
    await load(status("absent", "absent"));
    const t = h(<DictationModelRow modelId="turbo" />);
    const s = h(<DictationModelRow modelId="small" />);
    expect(t).toContain('data-state="absent"');
    expect(t).toContain("Best accuracy");
    expect(t).toContain(formatModelBytes(turbo.bytes));
    expect(t).toContain("Licence: MIT");
    expect(t).toContain("Recommended");
    expect(s).not.toContain("Recommended");
    expect(s).toContain("Light");
    expect(s).toContain(formatModelBytes(small.bytes));
    expect(t).toContain('data-testid="dictation-download-turbo"');
    expect(t).toContain(">Download<");
    expect(s).toContain('data-testid="dictation-download-small"');
    expect(t).not.toContain('role="progressbar"');
    expect(t).not.toContain("In use");
  });

  test("the description starts with a capital, and the name is the part before the size", async () => {
    await load(status("absent", "absent"));
    const t = h(<DictationModelRow modelId="turbo" />);
    expect(t).toContain(">Best accuracy<");
    expect(t).toContain("The most accurate choice");
  });

  test("rendering a card, whatever the state, never starts a download", async () => {
    for (const [a, b] of [["absent", "absent"], ["partial", "absent"], ["downloading", "verifying"], ["ready", "ready"]] as const) {
      __resetDictationStoreForTests();
      await load(status(a, b));
      h(<DictationModelRow modelId="turbo" />);
      h(<DictationModelRow modelId="small" />);
    }
    expect(calls).toEqual([]);
  });

  test("a model id outside the catalog renders nothing", async () => {
    await load(status("absent", "absent"));
    expect(h(<DictationModelRow modelId={"nope" as "turbo"} />)).toBe("");
  });

  test("partial: where it paused, Resume and Discard, no Download", async () => {
    await load(status("partial", "absent", {}, "turbo", 200_000_000));
    const html = h(<DictationModelRow modelId="turbo" />);
    expect(html).toContain('data-state="partial"');
    expect(html).toContain(">Resume download<");
    expect(html).toContain('data-testid="dictation-remove-turbo"');
    expect(html).toContain(">Discard<");
    expect(html).toContain(`Paused at ${formatModelBytes(200_000_000)} of ${formatModelBytes(turbo.bytes)}`);
    expect(html).not.toContain(">Download<");
  });

  test("downloading: a progress bar with its numbers, the received size, and Cancel", async () => {
    await load(status("absent", "absent"));
    applyDictationModelEvent({ type: "dictation_model", modelId: "turbo", phase: "downloading", receivedBytes: 287_000_000, totalBytes: 574_000_000 });
    const html = h(<DictationModelRow modelId="turbo" />);
    expect(html).toContain('data-state="downloading"');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuemin="0"');
    expect(html).toContain('aria-valuemax="574000000"');
    expect(html).toContain('aria-valuenow="287000000"');
    expect(html).toContain('aria-label="Downloading Best accuracy"');
    expect(html).toContain("width:50%");
    expect(html).toContain("287 MB of 574 MB");
    expect(html).toContain('data-testid="dictation-cancel-turbo"');
    expect(html).not.toContain(">Download<");
  });

  test("downloading: the bar never runs past the total", async () => {
    await load(status("absent", "absent"));
    applyDictationModelEvent({ type: "dictation_model", modelId: "turbo", phase: "downloading", receivedBytes: 900, totalBytes: 600 });
    const html = h(<DictationModelRow modelId="turbo" />);
    expect(html).toContain("width:100%");
    expect(html).toContain('aria-valuenow="600"');
  });

  test("verifying: says so and offers Cancel", async () => {
    await load(status("absent", "absent"));
    applyDictationModelEvent({ type: "dictation_model", modelId: "turbo", phase: "verifying", receivedBytes: turbo.bytes, totalBytes: turbo.bytes });
    const html = h(<DictationModelRow modelId="turbo" />);
    expect(html).toContain("Verifying…");
    expect(html).toContain('data-testid="dictation-cancel-turbo"');
  });

  test("ready and in use: Ready, In use, Remove, no Use this model", async () => {
    await load(status("ready", "ready"));
    const html = h(<DictationModelRow modelId="turbo" />);
    expect(html).toContain('data-testid="dictation-inuse-turbo"');
    expect(html).toContain("In use");
    expect(html).toContain("Ready");
    expect(html).toContain('data-testid="dictation-remove-turbo"');
    expect(html).toContain(">Remove<");
    expect(html).not.toContain("Use this model");
  });

  test("ready but not the chosen one: Use this model, and no In use badge", async () => {
    await load(status("ready", "ready"));
    const html = h(<DictationModelRow modelId="small" />);
    expect(html).toContain('data-testid="dictation-use-small"');
    expect(html).toContain("Use this model");
    expect(html).not.toContain("In use");
  });

  test("the chosen model that is not ready is not 'in use'", async () => {
    await load(status("absent", "ready"));
    expect(h(<DictationModelRow modelId="turbo" />)).not.toContain("In use");
  });

  test("a build without the helper cannot download", async () => {
    await load(status("absent", "absent", { helper: "missing" }));
    const html = h(<DictationModelRow modelId="turbo" />);
    expect(html).toMatch(/<button[^>]*data-testid="dictation-download-turbo"[^>]*disabled=""|<button[^>]*disabled=""[^>]*data-testid="dictation-download-turbo"/);
  });

  test("a failed download shows its error as an alert", async () => {
    await load(status("absent", "absent"));
    applyDictationModelEvent({ type: "dictation_model", modelId: "turbo", phase: "failed", receivedBytes: 0, totalBytes: 100, error: "no-space" });
    const html = h(<DictationModelRow modelId="turbo" />);
    expect(html).toContain('role="alert"');
    expect(html).toContain('data-testid="dictation-error-turbo"');
    expect(html).toContain("Not enough free disk space");
  });
});

describe("the panel", () => {
  test("closed it renders nothing, and has nothing subscribed to the store", () => {
    expect(h(<DictationSetup open={false} onClose={() => undefined} />)).toBe("");
  });

  test("open without a document (no DOM here) renders nothing instead of throwing", () => {
    expect(typeof document).toBe("undefined");
    expect(h(<DictationSetup open onClose={() => undefined} />)).toBe("");
  });

  test("the language note names the 99 languages and the weak two", () => {
    expect(DICTATION_LANGUAGE_NOTE).toContain("99 languages");
    expect(DICTATION_LANGUAGE_NOTE).toContain("Arabic");
    expect(DICTATION_LANGUAGE_NOTE).toContain("Hindi");
  });
});
