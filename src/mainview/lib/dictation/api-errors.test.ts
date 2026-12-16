// The dictation routes of the API client (docs/plans/agetor-whisper.md §3.11):
// paths, methods and bodies, and how a failed answer becomes a
// `DictationApiError` whose `code` the controller and the setup panel branch on.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { DictationErrorCode } from "../../../shared/dictation.ts";
import { ApiError, DictationApiError, api, dictationErrorCodeFrom } from "../api.ts";

interface Seen {
  url: string;
  init: RequestInit;
}

let seen: Seen[];
const realFetch = globalThis.fetch;

function stub(status: number, body: unknown): void {
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return status === 204
      ? new Response(null, { status })
      : new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

const last = () => seen.at(-1)!;
const pathOf = (s: Seen = last()) => new URL(s.url).pathname;
const headerOf = (name: string): string | undefined => (last().init.headers as Record<string, string> | undefined)?.[name];

beforeEach(() => {
  seen = [];
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const ALL_CODES: DictationErrorCode[] = [
  "busy", "helper-missing", "helper-crashed", "model-missing", "model-mismatch", "timeout",
  "cancelled", "too-long", "bad-request", "no-space", "network", "internal",
];

describe("dictationErrorCodeFrom", () => {
  for (const code of ALL_CODES) {
    test(`the body code "${code}" is used as it is, whatever the status`, () => {
      for (const status of [200, 400, 409, 413, 499, 500, 502, 503, 507]) {
        expect(dictationErrorCodeFrom(new ApiError("m", status, { code }))).toBe(code);
      }
    });
  }

  test("a body code beats the code its status would imply", () => {
    expect(dictationErrorCodeFrom(new ApiError("m", 409, { code: "model-mismatch" }))).toBe("model-mismatch");
    expect(dictationErrorCodeFrom(new ApiError("m", 413, { code: "internal" }))).toBe("internal");
    expect(dictationErrorCodeFrom(new ApiError("m", 400, { code: "no-space" }))).toBe("no-space");
  });

  test("with no usable body code, 409 is busy, 413 is too-long and 400 is bad-request", () => {
    for (const body of [null, undefined, "text", 5, {}, { error: "x" }, { code: "nonsense" }, { code: 7 }, { code: null }, []]) {
      expect(dictationErrorCodeFrom(new ApiError("m", 409, body))).toBe("busy");
      expect(dictationErrorCodeFrom(new ApiError("m", 413, body))).toBe("too-long");
      expect(dictationErrorCodeFrom(new ApiError("m", 400, body))).toBe("bad-request");
    }
  });

  test("any other status without a code is null", () => {
    for (const status of [401, 403, 404, 500, 502, 503, 507]) {
      expect(dictationErrorCodeFrom(new ApiError("m", status, { error: "x" }))).toBeNull();
      expect(dictationErrorCodeFrom(new ApiError("m", status, { code: "weird" }))).toBeNull();
    }
  });

  test("covers every code the shared type lists", () => {
    // If DictationErrorCode grows, this list and the client's must grow with it.
    const exhaustive: Record<DictationErrorCode, true> = {
      busy: true, "helper-missing": true, "helper-crashed": true, "model-missing": true, "model-mismatch": true,
      timeout: true, cancelled: true, "too-long": true, "bad-request": true, "no-space": true, network: true, internal: true,
    };
    expect(Object.keys(exhaustive).sort()).toEqual([...ALL_CODES].sort());
  });
});

describe("routes, methods and bodies", () => {
  test("status, settings patch, warm, cancel, microphone settings", async () => {
    stub(200, { helper: "ok" });
    await api.getDictation();
    expect([pathOf(), last().init.method ?? "GET"]).toEqual(["/dictation", "GET"]);

    await api.putDictationSettings({ words: ["a"] });
    expect([pathOf(), last().init.method]).toEqual(["/dictation/settings", "PUT"]);
    expect(JSON.parse(last().init.body as string)).toEqual({ words: ["a"] });

    await api.putDictationSettings({ model: "small" });
    expect(JSON.parse(last().init.body as string)).toEqual({ model: "small" });

    stub(204, null);
    await api.warmDictation();
    expect([pathOf(), last().init.method]).toEqual(["/dictation/warm", "POST"]);
    await api.cancelDictationTranscribe("a b/c");
    expect([pathOf(), last().init.method]).toEqual(["/dictation/transcribe/a%20b%2Fc", "DELETE"]);
    await api.openMicrophoneSettings();
    expect([pathOf(), last().init.method]).toEqual(["/dictation/open-mic-settings", "POST"]);
  });

  test("model download start, cancel and remove", async () => {
    stub(204, null);
    await api.startDictationModelDownload("turbo");
    expect([pathOf(), last().init.method]).toEqual(["/dictation/models/turbo/download", "POST"]);
    await api.cancelDictationModelDownload("small");
    expect([pathOf(), last().init.method]).toEqual(["/dictation/models/small/download", "DELETE"]);
    await api.removeDictationModel("small");
    expect([pathOf(), last().init.method]).toEqual(["/dictation/models/small", "DELETE"]);
  });

  test("append goes to the task's draft route with the text in a JSON body", async () => {
    stub(200, { id: "t1" });
    await api.appendTaskDraft("t 1", "hi");
    expect([pathOf(), last().init.method, last().init.body]).toEqual(["/tasks/t%201/draft/append", "POST", '{"text":"hi"}']);
  });

  test("every request carries the bearer token", async () => {
    stub(200, { helper: "ok" });
    await api.getDictation();
    expect(headerOf("authorization")).toStartWith("Bearer ");
  });

  test("detect and transcribe send the framed bytes as octet-stream, untouched", async () => {
    const body = new Uint8Array([1, 2, 3]);
    stub(200, { language: "pt" });
    expect(await api.detectDictationLanguage(body)).toEqual({ language: "pt" });
    expect(pathOf()).toBe("/dictation/detect");
    expect(headerOf("content-type")).toBe("application/octet-stream");
    expect(last().init.body).toBe(body);

    stub(200, { text: "t", language: "en", noSpeech: false });
    expect(await api.transcribeDictation(body)).toEqual({ text: "t", language: "en", noSpeech: false });
    expect(pathOf()).toBe("/dictation/transcribe");
    expect(last().init.method).toBe("POST");
    expect(headerOf("content-type")).toBe("application/octet-stream");
    expect(last().init.body).toBe(body);
  });

  test("transcribe hands its abort signal to fetch", async () => {
    const ac = new AbortController();
    stub(200, { text: "t", language: null, noSpeech: false });
    await api.transcribeDictation(new Uint8Array(1), ac.signal);
    expect(last().init.signal).toBe(ac.signal);
  });
});

describe("failures never leave the webview guessing", () => {
  test("detect never rejects: a server error, a bad body and a dead network all answer a null language", async () => {
    const body = new Uint8Array([1]);
    stub(500, { error: "x" });
    expect(await api.detectDictationLanguage(body)).toEqual({ language: null });
    stub(200, { language: 5 });
    expect(await api.detectDictationLanguage(body)).toEqual({ language: null });
    stub(200, null);
    expect(await api.detectDictationLanguage(body)).toEqual({ language: null });
    globalThis.fetch = (async () => {
      throw new Error("net");
    }) as unknown as typeof fetch;
    expect(await api.detectDictationLanguage(body)).toEqual({ language: null });
  });

  test("warm never rejects either", async () => {
    stub(503, { error: "x" });
    expect(await api.warmDictation()).toBeUndefined();
    globalThis.fetch = (async () => {
      throw new Error("net");
    }) as unknown as typeof fetch;
    expect(await api.warmDictation()).toBeUndefined();
  });

  test("transcribe rejects with a DictationApiError carrying status, message, body and the server's code", async () => {
    const cases: Array<[number, unknown, DictationErrorCode | null]> = [
      [409, { error: "busy" }, "busy"],
      [413, { error: "big" }, "too-long"],
      [400, { error: "bad frame" }, "bad-request"],
      [502, { error: "x", code: "helper-crashed" }, "helper-crashed"],
      [504, { error: "x", code: "timeout" }, "timeout"],
      [499, { error: "x", code: "cancelled" }, "cancelled"],
      [503, { error: "x", code: "model-missing" }, "model-missing"],
      [500, { error: "x" }, null],
      [500, { error: "x", code: "weird" }, null],
    ];
    for (const [status, body, code] of cases) {
      stub(status, body);
      const e = await api.transcribeDictation(new Uint8Array(1)).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(DictationApiError);
      expect(e).toBeInstanceOf(ApiError);
      const err = e as DictationApiError;
      expect(err.name).toBe("DictationApiError");
      expect(err.code).toBe(code);
      expect(err.status).toBe(status);
      expect(err.body).toEqual(body);
      expect(err.message).toBe("error" in (body as object) ? (body as { error: string }).error : "");
    }
  });

  test("the model and settings calls reject the same way, so the setup panel can word the failure", async () => {
    const calls: Array<() => Promise<unknown>> = [
      () => api.startDictationModelDownload("turbo"),
      () => api.cancelDictationModelDownload("turbo"),
      () => api.removeDictationModel("turbo"),
      () => api.putDictationSettings({ model: "small" }),
    ];
    for (const [status, code] of [[507, "no-space"], [502, "network"], [409, "model-mismatch"], [503, "helper-missing"], [400, "bad-request"]] as const) {
      stub(status, { error: "x", code });
      for (const call of calls) {
        const e = await call().catch((x: unknown) => x);
        expect(e).toBeInstanceOf(DictationApiError);
        expect((e as DictationApiError).code).toBe(code);
      }
    }
  });

  test("a failure that is not an HTTP answer passes through unwrapped", async () => {
    globalThis.fetch = (async () => {
      throw Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
    }) as unknown as typeof fetch;
    const e = await api.transcribeDictation(new Uint8Array(1)).catch((x: unknown) => x);
    expect(e).not.toBeInstanceOf(DictationApiError);
    expect((e as Error).name).toBe("AbortError");
  });
});
