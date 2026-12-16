// The dictation model manager against a local HTTP server that plays Hugging Face
// (docs/plans/agetor-whisper.md §4.4, TT2): resume, a server that ignores Range, extra and wrong bytes,
// free-disk refusal, cancel, remove, symlinks, redirects and the two seams. The catalog is replaced by two small
// files (the manager takes a `catalog` dependency for exactly this); the real catalog is used only to check the URL.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DICTATION_MODELS, DICTATION_MODEL_BASE, type DictationModel, type DictationModelId } from "../../shared/dictation.ts";
import { startFakeModelServer, type FakeModelMode, type FakeModelServer } from "../fixtures/dictation/stub-helper.ts";
import { DICTATION_DOWNLOAD_LIMITS, createDictationModels, DictationModelError, type DictationModelEvent, type DictationModels, type DictationModelsDeps } from "./models.ts";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "agetor-dictation-models-"));
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const bytesOf = (n: number, seed: number) => {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) & 255;
  return b;
};
const A = bytesOf(1_000_000, 1);
const B = bytesOf(300_000, 2);
const CATALOG: readonly DictationModel[] = [
  { id: "turbo", label: "turbo", file: "a.bin", bytes: A.length, sha256: sha(A), licence: "MIT" },
  { id: "small", label: "small", file: "b.bin", bytes: B.length, sha256: sha(B), licence: "MIT" },
];

const SAVED_ENV = {
  NODE_ENV: process.env.NODE_ENV,
  AGETOR_E2E_HARNESS_SEAMS: process.env.AGETOR_E2E_HARNESS_SEAMS,
  AGETOR_DICTATION_MODEL_BASE: process.env.AGETOR_DICTATION_MODEL_BASE,
};

let server: FakeModelServer;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

beforeAll(() => {
  server = startFakeModelServer();
  server.setFile("a.bin", A);
  server.setFile("b.bin", B);
});

afterEach(() => {
  server.setMode({ kind: "normal" });
  server.resetRequests();
  restoreEnv();
});

afterAll(() => {
  server.stop();
  restoreEnv();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

function restoreEnv(): void {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

/** The helper's `verify`, for real: size and SHA-256 of the file, failing the way the helper does. */
const hashVerify: DictationModelsDeps["verify"] = async (p, model) => {
  const data = new Uint8Array(fs.readFileSync(p));
  if (data.length !== model.bytes || sha(data) !== model.sha256) throw Object.assign(new Error("mismatch"), { code: "model-mismatch" });
};

interface Setup {
  m: DictationModels;
  dataDir: string;
  dir: string;
  events: DictationModelEvent[];
  verifyCalls: string[];
}

function setup(over: Partial<DictationModelsDeps> & { verifyDelayMs?: number } = {}): Setup {
  const dataDir = fs.mkdtempSync(path.join(ROOT, "d-"));
  const events: DictationModelEvent[] = [];
  const verifyCalls: string[] = [];
  const { verifyDelayMs, ...deps } = over;
  const m = createDictationModels({
    dataDir,
    emit: (e) => events.push(e),
    catalog: CATALOG,
    base: server.base,
    // A clock that moves 300 ms per call, so every progress callback clears the 250 ms throttle.
    now: (() => {
      let t = 0;
      return () => (t += 300);
    })(),
    verify: async (p, model) => {
      verifyCalls.push(p);
      if (verifyDelayMs) await sleep(verifyDelayMs);
      await hashVerify(p, model);
    },
    freeBytes: async () => 1e12,
    // The retry delay is a millisecond here; the tests of the delay itself pass their own.
    retryBaseMs: 1,
    ...deps,
  });
  return { m, dataDir, dir: path.join(dataDir, "dictation", "models"), events, verifyCalls };
}

async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await sleep(10);
  }
}

const phases = (events: DictationModelEvent[], id: DictationModelId = "turbo") => events.filter((e) => e.modelId === id).map((e) => e.phase);
const stateOf = async (m: DictationModels, id: DictationModelId) => (await m.status()).find((x) => x.id === id)!;
const partialOf = (s: Setup, id: DictationModelId = "turbo") => s.m.path(id) + ".partial";
const modeOf = (p: string) => fs.statSync(p).mode & 0o777;
const setMode = (mode: FakeModelMode) => server.setMode(mode);
const errorOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (e) {
    return e;
  }
};

/** A model window whose body the test feeds by hand. `feed` is set once the manager has asked for it. The body ignores the abort, like a socket that already delivered its bytes. */
function heldBody(bytes: number): { fetchImpl: typeof fetch; body: () => ReadableStreamDefaultController<Uint8Array> } {
  let ctl: ReadableStreamDefaultController<Uint8Array> | undefined;
  const fetchImpl = (() => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        ctl = c;
      },
    });
    return Promise.resolve(new Response(stream, { status: 206, headers: { "content-length": String(bytes), "content-range": `bytes 0-${bytes - 1}/${bytes}` } }));
  }) as unknown as typeof fetch;
  return {
    fetchImpl,
    body: () => {
      if (!ctl) throw new Error("the manager has not asked for the body yet");
      return ctl;
    },
  };
}

/** The folder replaced by a symlink to `outside` while a download or a verify is in flight; the real folder is moved aside (an open file keeps writing into it). */
function swapFolderForSymlink(s: Setup, outside: string): void {
  fs.renameSync(s.dir, `${s.dir}.real`);
  fs.symlinkSync(outside, s.dir);
}

/** A folder an attacker would like touched, with a decoy for each name the manager uses for model `small`. */
function decoyFolder(): { dir: string; files: Record<string, string>; snapshot: () => Record<string, string> } {
  const dir = fs.mkdtempSync(path.join(ROOT, "decoy-"));
  const files = { "b.bin": "DECOY-FINAL", "b.bin.partial": "DECOY-PARTIAL" };
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  const snapshot = (): Record<string, string> => Object.fromEntries(fs.readdirSync(dir).sort().map((n) => [n, fs.readFileSync(path.join(dir, n), "utf8")]));
  return { dir, files, snapshot };
}

describe("a normal download", () => {
  test("status goes absent -> downloading -> ready, the events say downloading, verifying, ready, and the file is exact", async () => {
    const s = setup();
    expect((await s.m.status()).every((x) => x.state === "absent" && x.receivedBytes === 0)).toBe(true);
    await s.m.start("turbo");
    expect((await stateOf(s.m, "turbo")).state).toBe("downloading");
    await until(() => phases(s.events).includes("ready"));
    const p = phases(s.events);
    expect(p[0]).toBe("downloading");
    expect(p.at(-2)).toBe("verifying");
    expect(p.at(-1)).toBe("ready");
    expect(s.events.at(-1)).toMatchObject({ type: "dictation_model", modelId: "turbo", phase: "ready", receivedBytes: A.length, totalBytes: A.length });
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
    expect(fs.existsSync(partialOf(s))).toBe(false);
    expect(await s.m.isReady("turbo")).toBe(true);
    expect(await stateOf(s.m, "turbo")).toEqual({ id: "turbo", state: "ready", receivedBytes: A.length });
  });

  test("folders are 0700 and the file 0600", async () => {
    const s = setup();
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("ready"));
    expect(modeOf(s.dir)).toBe(0o700);
    expect(modeOf(path.dirname(s.dir))).toBe(0o700);
    expect(modeOf(s.m.path("small"))).toBe(0o600);
  });

  test("one GET for a file smaller than a window (its Range is the whole file), asking for it by the catalog's name, with no cookies or credentials", async () => {
    const s = setup();
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("ready"));
    expect(server.requests).toHaveLength(1);
    const req = server.requests[0]!;
    expect(req.path).toBe("/a.bin");
    expect(req.range).toBe(`bytes=0-${A.length - 1}`);
    expect([...req.headers.keys()].filter((k) => ["cookie", "authorization", "proxy-authorization"].includes(k))).toEqual([]);
    expect(req.headers.get("accept-encoding")).toBe("identity");
  });

  test("start on a model that is already on disk goes straight to ready, with no request and no verify", async () => {
    const s = setup();
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("ready"));
    server.resetRequests();
    s.events.length = 0;
    s.verifyCalls.length = 0;
    await s.m.start("small");
    expect(phases(s.events, "small")).toEqual(["ready"]);
    expect(server.requests).toHaveLength(0);
    expect(s.verifyCalls).toHaveLength(0);
  });

  test("two presses make one download (even three, even while the first is still being prepared)", async () => {
    const s = setup();
    setMode({ kind: "slow", chunk: 100_000, delayMs: 20 });
    await Promise.all([s.m.start("small"), s.m.start("small")]);
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("ready"));
    expect(server.requests).toHaveLength(1);
    expect(phases(s.events, "small").filter((p) => p === "ready")).toHaveLength(1);
  });

  test("progress events are throttled to 4 a second (a frozen clock gives exactly one before verifying)", async () => {
    const frozen = setup({ now: () => 1000 });
    await frozen.m.start("small");
    await until(() => phases(frozen.events, "small").includes("ready"));
    expect(phases(frozen.events, "small").filter((p) => p === "downloading")).toHaveLength(1);

    setMode({ kind: "slow", chunk: 60_000, delayMs: 30 });
    const real = setup({ now: () => Date.now() });
    const t0 = Date.now();
    await real.m.start("turbo");
    await until(() => phases(real.events).includes("ready"), 20_000);
    const elapsed = Date.now() - t0;
    const downloading = phases(real.events).filter((p) => p === "downloading").length;
    expect(downloading).toBeGreaterThan(1);
    expect(downloading).toBeLessThanOrEqual(Math.ceil(elapsed / 250) + 1);
  }, 30_000);

  test("every event carries the model id and the catalog's total, and no URL or path", async () => {
    const s = setup();
    setMode({ kind: "drop", afterBytes: 100_000 });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("ready"));
    // The drop is retried inside the job (R2-S7), so what the listener sees is the whole run, retry included.
    expect(server.requests).toHaveLength(2);
    for (const e of s.events) {
      expect(e.totalBytes).toBe(A.length);
      expect(JSON.stringify(e)).not.toMatch(/127\.0\.0\.1|http|agetor-dictation|\/tmp|\/var/);
    }
  });
});

describe("where the download comes from", () => {
  async function urlsRequested(env: Record<string, string | undefined>, deps: Partial<DictationModelsDeps> = {}): Promise<{ urls: string[]; start: Promise<unknown> }> {
    const urls: string[] = [];
    const s = setup({
      base: undefined,
      fetchImpl: (async (u: unknown) => {
        urls.push(String(u));
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch,
      catalog: DICTATION_MODELS,
      ...deps,
    });
    // The seam is read when `start` is called: set it, call, restore at once, so the rest of the run never sees it.
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    const start = Promise.resolve(s.m.start("small"));
    restoreEnv();
    await start.catch(() => undefined);
    await sleep(100);
    return { urls, start };
  }

  test("the real catalog downloads from the pinned Hugging Face revision, by file name, over https", async () => {
    const { urls } = await urlsRequested({ NODE_ENV: undefined, AGETOR_E2E_HARNESS_SEAMS: undefined, AGETOR_DICTATION_MODEL_BASE: undefined });
    expect(urls).toEqual([`${DICTATION_MODEL_BASE}/ggml-small-q5_1.bin`]);
    expect(urls[0]).toBe("https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small-q5_1.bin");
  });

  test("the env seam is honored under NODE_ENV=test and under AGETOR_E2E_HARNESS_SEAMS=1", async () => {
    const asTest = await urlsRequested({ NODE_ENV: "test", AGETOR_DICTATION_MODEL_BASE: server.base });
    expect(asTest.urls).toEqual([`${server.base}/ggml-small-q5_1.bin`]);
    const asE2e = await urlsRequested({ NODE_ENV: undefined, AGETOR_E2E_HARNESS_SEAMS: "1", AGETOR_DICTATION_MODEL_BASE: server.base });
    expect(asE2e.urls).toEqual([`${server.base}/ggml-small-q5_1.bin`]);
  });

  test("outside a test or e2e run the seam is ignored and the real host is used", async () => {
    const { urls } = await urlsRequested({ NODE_ENV: undefined, AGETOR_E2E_HARNESS_SEAMS: undefined, AGETOR_DICTATION_MODEL_BASE: server.base });
    expect(urls).toEqual([`${DICTATION_MODEL_BASE}/ggml-small-q5_1.bin`]);
    const noFlag = await urlsRequested({ NODE_ENV: "production", AGETOR_E2E_HARNESS_SEAMS: "0", AGETOR_DICTATION_MODEL_BASE: server.base });
    expect(noFlag.urls).toEqual([`${DICTATION_MODEL_BASE}/ggml-small-q5_1.bin`]);
  });

  test("a base that is plain http to another machine is refused as internal, and the real host is not tried instead", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (u: unknown) => {
      urls.push(String(u));
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    const viaDep = setup({ base: "http://evil.example.com/x", fetchImpl });
    expect(((await errorOf(viaDep.m.start("small"))) as DictationModelError).code).toBe("internal");

    process.env.NODE_ENV = "test";
    process.env.AGETOR_DICTATION_MODEL_BASE = "http://evil.example.com/x";
    const viaEnv = setup({ base: undefined, fetchImpl });
    const err = await errorOf(viaEnv.m.start("small"));
    restoreEnv();
    expect((err as DictationModelError).code).toBe("internal");
    expect(urls).toEqual([]);
  });

  // R7-S7. A fetch that never touches a network: the first answer is a redirect to `location`, the second (what a manager that does not
  // check the hop would get from there) is the real model file. The URLs it was asked for are all that is recorded.
  function redirectThenModel(location: string): { fetchImpl: typeof fetch; urls: string[] } {
    const urls: string[] = [];
    const fetchImpl = ((u: unknown) => {
      urls.push(String(u));
      if (urls.length === 1) return Promise.resolve(new Response(null, { status: 302, headers: { location } }));
      return Promise.resolve(new Response(B, { status: 206, headers: { "content-length": String(B.length), "content-range": `bytes 0-${B.length - 1}/${B.length}` } }));
    }) as unknown as typeof fetch;
    return { fetchImpl, urls };
  }

  test("a redirect to plain http on another host is refused at that hop: only the first URL is asked for, and nothing is written (R7-S7)", async () => {
    const { fetchImpl, urls } = redirectThenModel("http://example.com/b.bin");
    const s = setup({ fetchImpl });
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("failed") || phases(s.events, "small").includes("ready"));
    // The refusal is the manager's own: it never asked the redirect's target, which would have handed it the real model.
    expect(urls).toEqual([`${server.base}/b.bin`]);
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "network" });
    expect(phases(s.events, "small")).not.toContain("ready");
    expect(s.verifyCalls).toEqual([]);
    expect(fs.existsSync(s.m.path("small"))).toBe(false);
  });

  test("the same double does follow a redirect to https, so the refusal above is the check and not the double (R7-S7 control)", async () => {
    const { fetchImpl, urls } = redirectThenModel("https://cdn.example.com/b.bin");
    const s = setup({ fetchImpl });
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("ready"));
    expect(urls).toEqual([`${server.base}/b.bin`, "https://cdn.example.com/b.bin"]);
    expect(fs.readFileSync(s.m.path("small")).equals(Buffer.from(B))).toBe(true);
  });

  test("a redirect from the https host to plain http, even to loopback, is refused: only a custom base may use http", async () => {
    // The real base (no `base` dependency): a redirect to the loopback test server is plain http, which only a custom base allows.
    const { fetchImpl, urls } = redirectThenModel(`${server.base}/b.bin`);
    const s = setup({ fetchImpl, base: DICTATION_MODEL_BASE });
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("failed") || phases(s.events, "small").includes("ready"));
    expect(urls).toHaveLength(1);
    expect(urls[0]!.startsWith("https://")).toBe(true);
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "network" });
    expect(s.verifyCalls).toEqual([]);
  });

  test("a redirect to a CDN path is followed, and a redirect loop is capped at five hops", async () => {
    setMode({ kind: "redirect" });
    const s = setup();
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("ready"));
    expect(server.requests.map((r) => r.path)).toEqual(["/b.bin", "/cdn/b.bin"]);

    server.resetRequests();
    setMode({ kind: "redirect-loop" });
    const loop = setup();
    await loop.m.start("small");
    await until(() => phases(loop.events, "small").includes("failed"));
    expect(loop.events.at(-1)).toMatchObject({ phase: "failed", error: "network" });
    expect(server.requests).toHaveLength(6);
  });
});

describe("a dropped connection and the server's answers to Range", () => {
  /** A fetch whose first answer delivers `first` bytes of the window and then ends (`hard`: errors) the body; every later one is a plain 503. */
  function dropThenDead(first: number, hard: boolean): { fetchImpl: typeof fetch; calls: string[] } {
    const calls: string[] = [];
    const fetchImpl = ((_url: unknown, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      calls.push(range);
      if (calls.length > 1) return Promise.resolve(new Response(null, { status: 503 }));
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(A.subarray(0, first));
          // An errored stream drops what is still queued, so the reset comes after the reader has had the bytes.
          if (hard) setTimeout(() => c.error(new TypeError("connection reset")), 30);
          else c.close();
        },
      });
      return Promise.resolve(new Response(stream, { status: 206, headers: { "content-length": String(A.length), "content-range": `bytes 0-${A.length - 1}/${A.length}` } }));
    }) as typeof fetch;
    return { fetchImpl, calls };
  }

  test("a drop mid-window is retried from the bytes that arrived: one press, an exact file, and the retry's Range starts where the drop was (R2-S7)", async () => {
    setMode({ kind: "drop" });
    const s = setup();
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("ready") || phases(s.events).includes("failed"));
    expect(phases(s.events)).not.toContain("failed");
    expect(server.requests).toHaveLength(2);
    const dropped = Number(/^bytes=(\d+)-/.exec(server.requests[1]!.range!)![1]);
    expect(dropped).toBeGreaterThan(0);
    expect(dropped).toBeLessThan(A.length);
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
    expect(s.verifyCalls).toHaveLength(1);
  });

  test("a drop that cannot be retried keeps the .partial (status `partial`, error `network`), and the next press resumes with a Range request", async () => {
    for (const hard of [false, true]) {
      const dead = dropThenDead(200_000, hard);
      const s = setup({ fetchImpl: dead.fetchImpl, base: loopback });
      await s.m.start("turbo");
      await until(() => phases(s.events).includes("failed"));
      expect(s.events.find((e) => e.phase === "failed")).toMatchObject({ error: "network" });
      expect(dead.calls).toHaveLength(1 + DICTATION_DOWNLOAD_LIMITS.windowRetries);
      const size = fs.statSync(partialOf(s)).size;
      expect(size).toBe(200_000);
      expect(await stateOf(s.m, "turbo")).toEqual({ id: "turbo", state: "partial", receivedBytes: size });
      expect(await s.m.isReady("turbo")).toBe(false);

      server.resetRequests();
      s.events.length = 0;
      const s2 = setup({ dataDir: s.dataDir });
      await s2.m.start("turbo");
      await until(() => phases(s2.events).includes("ready"));
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]!.range).toBe(`bytes=${size}-${A.length - 1}`);
      expect(fs.readFileSync(s2.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
    }
  });

  test("a 200 answer to a Range request starts over: the file is still exact", async () => {
    const s = setup();
    plantPartial(s);
    setMode({ kind: "ignore-range" });
    server.resetRequests();
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("ready"));
    expect(server.requests[0]!.range).not.toBeNull();
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
    expect(s.verifyCalls).toHaveLength(1);
  });

  test("a 416 keeps the partial and asks again with a Range, up to the cap, then gives up with `network` (R2-S6; it used to restart once without Range)", async () => {
    const s = setup();
    const head = plantPartial(s);
    setMode({ kind: "416-always" });
    server.resetRequests();
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "network" });
    expect(server.requests).toHaveLength(1 + DICTATION_DOWNLOAD_LIMITS.windowRetries);
    expect(server.requests.every((r) => r.range === `bytes=${head.length}-${A.length - 1}`)).toBe(true);
    expect(Buffer.from(fs.readFileSync(partialOf(s))).equals(Buffer.from(head))).toBe(true);
  });

  test("an unexpected status is `network` and keeps nothing it should not", async () => {
    setMode({ kind: "status", status: 503 });
    const s = setup();
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("failed"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "network" });
    expect(s.verifyCalls).toHaveLength(0);
    expect(fs.existsSync(s.m.path("small"))).toBe(false);
  });
});

describe("bytes that are not the model", () => {
  test("more bytes than the catalog says: stop at once, delete the .partial, `model-mismatch`, never verified", async () => {
    setMode({ kind: "extra", extra: 5000 });
    const s = setup();
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "model-mismatch" });
    expect(fs.existsSync(partialOf(s))).toBe(false);
    expect(fs.existsSync(s.m.path("turbo"))).toBe(false);
    expect(s.verifyCalls).toHaveLength(0);
    expect((await stateOf(s.m, "turbo")).state).toBe("absent");
  });

  test("the right size with the wrong bytes: the helper's verify says mismatch, the partial and the file are deleted", async () => {
    setMode({ kind: "wrong" });
    const s = setup();
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "model-mismatch" });
    expect(s.verifyCalls).toEqual([partialOf(s)]);
    expect(fs.existsSync(partialOf(s))).toBe(false);
    expect(fs.existsSync(s.m.path("turbo"))).toBe(false);
    expect(phases(s.events)).not.toContain("ready");
  });

  test("any other verify failure keeps the complete .partial and reports that code; an unknown one is `internal`", async () => {
    const missing = setup({ verify: async () => {
        throw Object.assign(new Error("x"), { code: "helper-missing" });
      } });
    await missing.m.start("small");
    await until(() => phases(missing.events, "small").includes("failed"));
    expect(missing.events.at(-1)).toMatchObject({ error: "helper-missing" });
    expect(fs.statSync(partialOf(missing, "small")).size).toBe(B.length);

    const weird = setup({ verify: async () => {
        throw new Error("weird /secret");
      } });
    await weird.m.start("small");
    await until(() => phases(weird.events, "small").includes("failed"));
    expect(weird.events.at(-1)).toMatchObject({ error: "internal" });
    expect(JSON.stringify(weird.events)).not.toContain("secret");
  });

  test("discardCorrupt deletes the final file and says `removed`", async () => {
    const s = setup();
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("ready"));
    await s.m.discardCorrupt("small");
    expect(fs.existsSync(s.m.path("small"))).toBe(false);
    expect(phases(s.events, "small").at(-1)).toBe("removed");
    expect((await stateOf(s.m, "small")).state).toBe("absent");
  });
});

describe("free disk space", () => {
  test("less than the model plus 200 MB free is `no-space` before any request, and leaves no job behind", async () => {
    const s = setup({ freeBytes: async () => A.length + 100 });
    const err = await errorOf(s.m.start("turbo"));
    expect(err).toBeInstanceOf(DictationModelError);
    expect((err as DictationModelError).code).toBe("no-space");
    expect(server.requests).toHaveLength(0);
    expect((await stateOf(s.m, "turbo")).state).toBe("absent");
  });

  test("the bytes already in a .partial count, exactly at the boundary", async () => {
    const s = setup();
    fs.mkdirSync(s.dir, { recursive: true });
    fs.writeFileSync(path.join(s.dir, "a.bin.partial"), A.slice(0, 400_000));
    const need = A.length - 400_000 + 200 * 1024 * 1024;
    const tooLittle = createDictationModels({ dataDir: s.dataDir, emit: () => {}, catalog: CATALOG, base: server.base, verify: hashVerify, freeBytes: async () => need - 1 });
    expect(((await errorOf(tooLittle.start("turbo"))) as DictationModelError).code).toBe("no-space");
    expect(server.requests).toHaveLength(0);

    const events: DictationModelEvent[] = [];
    const enough = createDictationModels({ dataDir: s.dataDir, emit: (e) => events.push(e), catalog: CATALOG, base: server.base, verify: hashVerify, freeBytes: async () => need });
    await enough.start("turbo");
    await until(() => events.some((e) => e.phase === "ready" || e.phase === "failed"));
    expect(events.at(-1)!.phase).toBe("ready");
    expect(server.requests[0]!.range).toBe(`bytes=400000-${A.length - 1}`);
  });

  test("a free-space probe that throws is `unknown`, not `no space`: the download goes ahead", async () => {
    const s = setup({
      freeBytes: async () => {
        throw new Error("statfs failed");
      },
    });
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("ready"));
  });

  // The free-space check passed, and then something else filled the disk: the write itself says so.
  test.each([
    ["ENOSPC", "no-space"],
    ["EDQUOT", "no-space"],
    ["EIO", "internal"],
  ] as const)("a write that fails with %s ends the download as `%s`, with the bytes before it kept and no retry", async (code, error) => {
    const realOpen = fsp.open;
    const open = spyOn(fsp, "open").mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
      const fh = await realOpen(...args);
      const realWrite = fh.write.bind(fh) as (...a: unknown[]) => Promise<{ bytesWritten: number; buffer: Uint8Array }>;
      let writes = 0;
      fh.write = ((...a: unknown[]) => (++writes > 1 ? Promise.reject(Object.assign(new Error("disk"), { code })) : realWrite(...a))) as unknown as typeof fh.write;
      return fh;
    }) as typeof fsp.open);
    try {
      const fake = rangeFake(A);
      const s = setup({ fetchImpl: fake.fetchImpl, base: loopback, windowBytes: 100_000 });
      await s.m.start("turbo");
      await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
      expect(s.events.at(-1)).toMatchObject({ phase: "failed", error, receivedBytes: 100_000 });
      expect(fake.calls).toHaveLength(2);
      expect(Buffer.from(fs.readFileSync(partialOf(s))).equals(Buffer.from(A.subarray(0, 100_000)))).toBe(true);
    } finally {
      open.mockRestore();
    }
  });

  test("the real statfs probe works on the models folder", async () => {
    const s = setup({ freeBytes: undefined });
    await s.m.start("small");
    await until(() => phases(s.events, "small").some((p) => p === "ready" || p === "failed" ));
    expect(phases(s.events, "small").at(-1)).not.toBe("failed");
  });
});

describe("cancel, remove and shutdown", () => {
  test("cancel mid-download keeps the .partial, says `cancelled` once, and the next press resumes", async () => {
    setMode({ kind: "slow", chunk: 50_000, delayMs: 40 });
    const s = setup();
    await s.m.start("turbo");
    await until(() => fs.existsSync(partialOf(s)) && fs.statSync(partialOf(s)).size > 100_000);
    await s.m.cancel("turbo");
    expect(phases(s.events).at(-1)).toBe("cancelled");
    const size = fs.statSync(partialOf(s)).size;
    expect(size).toBeGreaterThan(0);
    expect(size).toBeLessThan(A.length);
    await sleep(250);
    expect(phases(s.events).filter((p) => p === "cancelled")).toHaveLength(1);
    expect(phases(s.events).at(-1)).toBe("cancelled");
    expect((await stateOf(s.m, "turbo")).state).toBe("partial");

    setMode({ kind: "normal" });
    server.resetRequests();
    s.events.length = 0;
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("ready"));
    expect(server.requests[0]!.range).toMatch(new RegExp(`^bytes=\\d+-${A.length - 1}$`));
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
  });

  test("cancel during `verifying` is `cancelled`: the late verify result is discarded and the complete .partial stays", async () => {
    const s = setup({ verifyDelayMs: 400 });
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("verifying"));
    expect((await stateOf(s.m, "small")).state).toBe("verifying");
    await s.m.cancel("small");
    expect(phases(s.events, "small").at(-1)).toBe("cancelled");
    await sleep(700);
    expect(phases(s.events, "small").at(-1)).toBe("cancelled");
    expect(phases(s.events, "small")).not.toContain("ready");
    expect(fs.existsSync(s.m.path("small"))).toBe(false);
    expect(fs.statSync(partialOf(s, "small")).size).toBe(B.length);
    expect((await stateOf(s.m, "small")).state).toBe("partial");
    server.resetRequests();
    s.events.length = 0;
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("ready"));
    expect(server.requests).toHaveLength(0);
  });

  // R7-N2. The helper's answer to a `verify` that was let go of (cancel, or Remove) arrives late, after a new download of the same
  // model has begun. A late `model-mismatch` must not delete the file the new download is verifying, and must say nothing.
  test.each([["cancel"], ["remove"]] as const)("a failed verify that answers after %s and a new Download must not delete the new download's file or say anything: it completes (R7-N2)", async (how) => {
    const calls: Array<{ settle: (err: Error | null) => void; settled: boolean }> = [];
    const verify: DictationModelsDeps["verify"] = (_p, model) =>
      new Promise<void>((resolve, reject) => {
        const call = {
          settled: false,
          settle: (err: Error | null) => {
            call.settled = true;
            if (err) reject(err);
            else resolve(hashVerify(_p, model));
          },
        };
        calls.push(call);
      });
    const s = setup({ verify });
    await s.m.start("small");
    await until(() => calls.length === 1);
    expect((await stateOf(s.m, "small")).state).toBe("verifying");
    if (how === "cancel") await s.m.cancel("small");
    else await s.m.remove("small");
    // The new download of the same model: its own verify is the second call and is still waiting.
    await s.m.start("small");
    await until(() => calls.length === 2);
    expect(fs.statSync(partialOf(s, "small")).size).toBe(B.length);
    // The old job's helper answers now, with the failure that would delete a partial.
    calls[0]!.settle(Object.assign(new Error("mismatch"), { code: "model-mismatch" }));
    // Positive control: the old answer has been consumed. Round trips through the event loop and the disk let a stray delete run.
    for (let i = 0; i < 3; i++) {
      await new Promise<void>((r) => setImmediate(r));
      await fsp.lstat(s.dir);
    }
    expect(calls[0]!.settled).toBe(true);
    expect(fs.existsSync(partialOf(s, "small"))).toBe(true);
    calls[1]!.settle(null);
    await until(() => phases(s.events, "small").includes("ready") || phases(s.events, "small").includes("failed"));
    expect(phases(s.events, "small").at(-1)).toBe("ready");
    expect(phases(s.events, "small")).not.toContain("failed");
    expect(fs.readFileSync(s.m.path("small")).equals(Buffer.from(B))).toBe(true);
    expect(fs.existsSync(partialOf(s, "small"))).toBe(false);
  });

  test("a cancel that lands while the verified file is being moved into place is too late: `ready` is the last word, with no `cancelled`", async () => {
    const realRename = fsp.rename;
    let letGo!: () => void;
    const held = new Promise<void>((r) => (letGo = r));
    let renaming = false;
    const rename = spyOn(fsp, "rename").mockImplementation((async (from: string, to: string) => {
      renaming = true;
      await held;
      await realRename(from, to);
    }) as typeof fsp.rename);
    try {
      const s = setup();
      await s.m.start("small");
      await until(() => renaming);
      const cancelled = s.m.cancel("small");
      letGo();
      await cancelled;
      expect(phases(s.events, "small").at(-1)).toBe("ready");
      expect(phases(s.events, "small")).not.toContain("cancelled");
      expect(await stateOf(s.m, "small")).toEqual({ id: "small", state: "ready", receivedBytes: B.length });
    } finally {
      letGo();
      rename.mockRestore();
    }
  });

  test("cancel with nothing running is a no-op (no event)", async () => {
    const s = setup();
    await s.m.cancel("turbo");
    expect(s.events).toEqual([]);
  });

  test("shutdown stops downloads quietly, keeps every .partial, and refuses further starts", async () => {
    setMode({ kind: "slow", chunk: 50_000, delayMs: 40 });
    const s = setup();
    await s.m.start("turbo");
    await until(() => fs.existsSync(partialOf(s)) && fs.statSync(partialOf(s)).size > 100_000);
    const before = s.events.length;
    await s.m.shutdown();
    await sleep(150);
    expect(s.events.length).toBe(before);
    expect(fs.existsSync(partialOf(s))).toBe(true);
    expect(((await errorOf(s.m.start("turbo"))) as DictationModelError).code).toBe("internal");
  });

  // R7-S6. A body the test feeds by hand (and which, like a socket that already delivered the bytes, ignores the abort), so the write of
  // the second chunk lands after the stop, on the real disk, at a moment the test picks.
  test.each([["shutdown"], ["cancel"], ["remove"]] as const)(
    "a write that completes after %s began reports no progress: the only event after the stop is the stop's own (R7-S6)",
    async (how) => {
      const held = heldBody(B.length);
      const s = setup({ fetchImpl: held.fetchImpl });
      await s.m.start("small");
      await until(() => {
        try {
          held.body();
          return true;
        } catch {
          return false;
        }
      });
      const body = held.body();
      body.enqueue(B.subarray(0, 100_000));
      // The first chunk is on disk and reported: the download is mid-window.
      await until(() => s.events.some((e) => e.phase === "downloading" && e.receivedBytes === 100_000));
      const before = s.events.length;
      const stop = how === "shutdown" ? s.m.shutdown() : how === "cancel" ? s.m.cancel("small") : s.m.remove("small");
      // The stop has been requested (its reason is set synchronously); only now does the rest of the body arrive and get written.
      body.enqueue(B.subarray(100_000));
      body.close();
      await stop;
      // Positive control: the second chunk really was written after the stop (so a stray progress had a chance to be sent). A remove
      // deletes the file, so there the stop itself having waited for the job is the control.
      if (how !== "remove") {
        await until(() => fs.statSync(partialOf(s, "small")).size === B.length);
        expect(fs.statSync(partialOf(s, "small")).size).toBe(B.length);
      }
      const after = s.events.slice(before).map((e) => e.phase);
      expect(after).toEqual(how === "shutdown" ? [] : [how === "cancel" ? "cancelled" : "removed"]);
    },
  );

  test("a restart sees `partial` and never resumes by itself", async () => {
    setMode({ kind: "slow", chunk: 50_000, delayMs: 40 });
    const s = setup();
    await s.m.start("turbo");
    await until(() => fs.existsSync(partialOf(s)) && fs.statSync(partialOf(s)).size > 100_000);
    await s.m.shutdown();
    server.resetRequests();
    const events: DictationModelEvent[] = [];
    const fresh = createDictationModels({ dataDir: s.dataDir, emit: (e) => events.push(e), catalog: CATALOG, base: server.base, verify: hashVerify });
    expect((await stateOf(fresh, "turbo")).state).toBe("partial");
    await sleep(300);
    expect(server.requests).toHaveLength(0);
    expect(events).toEqual([]);
  });

  test("creating the manager and reading its status never downloads or creates anything", async () => {
    const s = setup();
    await s.m.status();
    await s.m.isReady("small");
    await sleep(100);
    expect(server.requests).toHaveLength(0);
    expect(fs.existsSync(s.dir)).toBe(false);
  });

  test("remove while downloading aborts it, deletes the .partial and says `removed`; it is idempotent", async () => {
    setMode({ kind: "slow", chunk: 50_000, delayMs: 40 });
    const s = setup();
    await s.m.start("turbo");
    await until(() => fs.existsSync(partialOf(s)) && fs.statSync(partialOf(s)).size > 100_000);
    await s.m.remove("turbo");
    expect(phases(s.events).at(-1)).toBe("removed");
    expect(fs.existsSync(partialOf(s))).toBe(false);
    await sleep(200);
    expect(phases(s.events).at(-1)).toBe("removed");
    await s.m.remove("turbo");
    expect(s.events.at(-1)).toMatchObject({ phase: "removed", receivedBytes: 0 });
  });

  test("remove deletes a ready model and its .partial", async () => {
    const s = setup();
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("ready"));
    fs.writeFileSync(partialOf(s, "small"), "leftover");
    await s.m.remove("small");
    expect(fs.existsSync(s.m.path("small"))).toBe(false);
    expect(fs.existsSync(partialOf(s, "small"))).toBe(false);
    expect((await stateOf(s.m, "small")).state).toBe("absent");
  });
});

describe("only a catalog id picks a file", () => {
  test.each([["../x"], [""], ["turbo/../small"], ["a.bin"], ["TURBO"], [null], [undefined], [{ id: "turbo" }]])("%j is refused with bad-request everywhere", async (bad) => {
    const s = setup();
    const id = bad as never;
    for (const call of [() => s.m.start(id), () => s.m.cancel(id), () => s.m.remove(id), () => s.m.discardCorrupt(id), () => s.m.isReady(id), async () => s.m.path(id)]) {
      expect(((await errorOf(call())) as DictationModelError | null)?.code).toBe("bad-request");
    }
    expect(server.requests).toHaveLength(0);
  });

  test("a catalog whose file name is not a bare name is refused", async () => {
    const evil = setup({ catalog: [{ ...CATALOG[0]!, file: "../escape.bin" }, CATALOG[1]!] });
    expect(((await errorOf(evil.m.start("turbo"))) as DictationModelError).code).toBe("bad-request");
    const dot = setup({ catalog: [{ ...CATALOG[0]!, file: ".hidden" }, CATALOG[1]!] });
    expect(((await errorOf(dot.m.start("turbo"))) as DictationModelError).code).toBe("bad-request");
  });
});

describe("symlinks and odd files in the models folder", () => {
  test("a symlinked .partial is not followed: the victim is untouched and a real file is written", async () => {
    const s = setup();
    const victim = path.join(ROOT, "victim-partial");
    fs.writeFileSync(victim, "SECRET");
    fs.mkdirSync(s.dir, { recursive: true });
    fs.symlinkSync(victim, path.join(s.dir, "a.bin.partial"));
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("ready"));
    expect(fs.readFileSync(victim, "utf8")).toBe("SECRET");
    expect(fs.lstatSync(s.m.path("turbo")).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
  });

  test("a symlink where the model should be is not `ready` and is replaced by the rename, never written through", async () => {
    const s = setup();
    const victim = path.join(ROOT, "victim-model");
    fs.writeFileSync(victim, "SECRET");
    fs.mkdirSync(s.dir, { recursive: true });
    fs.symlinkSync(victim, s.m.path("turbo"));
    expect(await s.m.isReady("turbo")).toBe(false);
    expect((await stateOf(s.m, "turbo")).state).toBe("absent");
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("ready"));
    expect(fs.readFileSync(victim, "utf8")).toBe("SECRET");
    expect(fs.lstatSync(s.m.path("turbo")).isSymbolicLink()).toBe(false);
  });

  test("a model file of the wrong size is not `ready`", async () => {
    const s = setup();
    fs.mkdirSync(s.dir, { recursive: true });
    fs.writeFileSync(s.m.path("small"), B.slice(0, B.length - 1));
    expect(await s.m.isReady("small")).toBe(false);
    fs.writeFileSync(s.m.path("small"), B);
    expect(await s.m.isReady("small")).toBe(true);
  });

  test("a symlinked models folder is never read through: it is replaced, and the folder it pointed at is untouched", async () => {
    const s = setup();
    const outside = fs.mkdtempSync(path.join(ROOT, "outside-"));
    fs.chmodSync(outside, 0o755);
    fs.writeFileSync(path.join(outside, "b.bin"), B);
    fs.mkdirSync(path.join(s.dataDir, "dictation"));
    fs.symlinkSync(outside, s.dir);
    expect(await s.m.isReady("small")).toBe(false);
    expect((await stateOf(s.m, "small")).state).toBe("absent");
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("ready"));
    expect(fs.lstatSync(s.dir).isSymbolicLink()).toBe(false);
    expect(fs.readdirSync(outside)).toEqual(["b.bin"]);
    expect(modeOf(outside)).toBe(0o755);
  });

  // R7-N3. The folder is swapped for a symlink after the checks at the start have passed. Whatever the manager does next, the folder
  // the link points at (here with a decoy under each of the manager's names) is neither read, written, replaced nor deleted.
  test("the folder swapped for a symlink during a download: the download fails, never verifies, and the folder it pointed at is unchanged (R7-N3)", async () => {
    const held = heldBody(B.length);
    const s = setup({ fetchImpl: held.fetchImpl });
    const decoy = decoyFolder();
    const before = decoy.snapshot();
    await s.m.start("small");
    await until(() => {
      try {
        held.body();
        return true;
      } catch {
        return false;
      }
    });
    held.body().enqueue(B.subarray(0, 100_000));
    await until(() => s.events.some((e) => e.phase === "downloading" && e.receivedBytes === 100_000));
    swapFolderForSymlink(s, decoy.dir);
    held.body().enqueue(B.subarray(100_000));
    held.body().close();
    await until(() => phases(s.events, "small").some((p) => p === "failed" || p === "ready"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "internal" });
    expect(s.verifyCalls).toEqual([]);
    expect(decoy.snapshot()).toEqual(before);
    expect(fs.lstatSync(s.dir).isSymbolicLink()).toBe(true);
    // The bytes went to the real folder it was moved to, never through the link.
    expect(fs.statSync(`${s.dir}.real/b.bin.partial`).size).toBe(B.length);
    expect(fs.existsSync(`${s.dir}.real/b.bin`)).toBe(false);
  });

  test.each([["verifies"], ["fails the hash"]] as const)("the folder swapped for a symlink while the helper %s: nothing is renamed into, replaced in or deleted from the folder it pointed at (R7-N3)", async (how) => {
    const decoy = decoyFolder();
    const before = decoy.snapshot();
    let s!: Setup;
    s = setup({
      verify: async () => {
        swapFolderForSymlink(s, decoy.dir);
        if (how === "fails the hash") throw Object.assign(new Error("mismatch"), { code: "model-mismatch" });
      },
    });
    await s.m.start("small");
    await until(() => phases(s.events, "small").some((p) => p === "failed" || p === "ready"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: how === "verifies" ? "internal" : "model-mismatch" });
    expect(decoy.snapshot()).toEqual(before);
    expect(fs.lstatSync(s.dir).isSymbolicLink()).toBe(true);
    // The complete partial is where the swap left it, in the real folder: a hash that fails is not deleted through a link either.
    expect(fs.statSync(`${s.dir}.real/b.bin.partial`).size).toBe(B.length);
    expect(fs.existsSync(`${s.dir}.real/b.bin`)).toBe(false);
  });

  test("Remove and discardCorrupt with the folder swapped for a symlink delete nothing in the folder it pointed at (R7-N3)", async () => {
    const s = setup();
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("ready"));
    const decoy = decoyFolder();
    const before = decoy.snapshot();
    swapFolderForSymlink(s, decoy.dir);
    await s.m.remove("small");
    await s.m.discardCorrupt("small");
    expect(decoy.snapshot()).toEqual(before);
    expect(fs.existsSync(`${s.dir}.real/b.bin`)).toBe(true);
    expect(s.events.filter((e) => e.phase === "removed")).toHaveLength(2);
  });

  test("a folder that is too open is tightened to 0700", async () => {
    const s = setup();
    fs.mkdirSync(s.dir, { recursive: true });
    fs.chmodSync(s.dir, 0o777);
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("ready"));
    expect(modeOf(s.dir)).toBe(0o700);
  });

  test("a FIFO where the .partial should be is replaced and does not hang the download", async () => {
    const s = setup();
    fs.mkdirSync(s.dir, { recursive: true });
    const fifo = Bun.spawnSync(["mkfifo", path.join(s.dir, "b.bin.partial")]);
    expect(fifo.exitCode).toBe(0);
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("ready"));
    expect(fs.readFileSync(s.m.path("small")).equals(Buffer.from(B))).toBe(true);
  });

  test("a .partial that is larger than the model is not a partial of it and is deleted", async () => {
    const s = setup();
    fs.mkdirSync(s.dir, { recursive: true });
    fs.writeFileSync(path.join(s.dir, "b.bin.partial"), new Uint8Array(B.length + 10));
    expect((await stateOf(s.m, "small")).receivedBytes).toBe(B.length);
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("ready"));
    expect(server.requests[0]!.range).toBe(`bytes=0-${B.length - 1}`);
    expect(fs.readFileSync(s.m.path("small")).equals(Buffer.from(B))).toBe(true);
  });
});

describe("a listener that throws", () => {
  test("never breaks a download", async () => {
    const s = setup({
      emit: () => {
        throw new Error("listener blew up");
      },
    });
    await s.m.start("small");
    await until(() => fs.existsSync(s.m.path("small")));
    expect(await s.m.isReady("small")).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// R-S9 (windows), R-S10 (a wrong answer never touches the partial), R-S21 (wrong-offset 206, the 30 s stall), R-N6 (order of the
// `failed` event). These run against a fake `fetch` that obeys what is known about a real Range server: 206 with a Content-Range
// and a Content-Length that match the bytes it sends, 200 with the whole file when there is no Range, and a body that is enqueued
// as fast as the "network" delivers it, whether or not the reader keeps up (which is how the real fetch buffers: the bytes are in
// memory before the consumer asks for them).
// ---------------------------------------------------------------------------------------------------------------------

interface FakeCall {
  range: string | null;
  /** The bytes the "network" put in front of the reader for this response. */
  served: number;
}

interface RangeFake {
  fetchImpl: typeof fetch;
  calls: FakeCall[];
}

const streamOf = (bytes: Uint8Array, chunk = 1 << 20): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += chunk) c.enqueue(bytes.subarray(i, Math.min(i + chunk, bytes.length)));
      c.close();
    },
  });

function rangeFake(
  file: Uint8Array,
  reply?: (ask: { offset: number; end: number; range: string | null }) => Response | null,
): RangeFake {
  const calls: FakeCall[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const range = new Headers(init?.headers).get("range");
    const m = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
    const offset = m ? Number(m[1]) : 0;
    const end = m ? Math.min(m[2] ? Number(m[2]) : file.length - 1, file.length - 1) : file.length - 1;
    const call: FakeCall = { range, served: 0 };
    calls.push(call);
    const custom = reply?.({ offset, end, range }) ?? null;
    if (custom) return custom;
    const body = file.subarray(offset, end + 1);
    call.served = body.length;
    const headers: Record<string, string> = { "content-length": String(body.length) };
    if (m) headers["content-range"] = `bytes ${offset}-${end}/${file.length}`;
    return new Response(streamOf(body), { status: m ? 206 : 200, headers });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

/** A partial download of `a.bin` holding its first `n` bytes. */
function plantPartial(s: Setup, n = 400_000): Uint8Array {
  fs.mkdirSync(s.dir, { recursive: true, mode: 0o700 });
  const head = A.slice(0, n);
  fs.writeFileSync(path.join(s.dir, "a.bin.partial"), head, { mode: 0o600 });
  return head;
}

const loopback = "http://127.0.0.1:1";

describe("R-S9: a fast download is fetched in windows (memory and main-thread lag stay bounded)", () => {
  test("the windows are 16 to 32 MiB and the stall timeout is 30 s", () => {
    expect(DICTATION_DOWNLOAD_LIMITS.windowBytes).toBeGreaterThanOrEqual(16 * 1024 * 1024);
    expect(DICTATION_DOWNLOAD_LIMITS.windowBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
    expect(DICTATION_DOWNLOAD_LIMITS.stallTimeoutMs).toBe(30_000);
  });

  test("no response is larger than a window, the windows are contiguous, and the file is exact", async () => {
    const fake = rangeFake(A);
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback, windowBytes: 64_000 });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("ready") || phases(s.events).includes("failed"));
    expect(phases(s.events).at(-1)).toBe("ready");
    const windows = Math.ceil(A.length / 64_000);
    expect(fake.calls).toHaveLength(windows);
    expect(Math.max(...fake.calls.map((c) => c.served))).toBeLessThanOrEqual(64_000);
    expect(fake.calls.map((c) => c.range)).toEqual(
      Array.from({ length: windows }, (_, i) => `bytes=${i * 64_000}-${Math.min((i + 1) * 64_000, A.length) - 1}`),
    );
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
    expect(s.verifyCalls).toHaveLength(1);
  });

  test("a server that sends more than the window asked for is read only up to the window", async () => {
    // The local fake server answers `bytes=N-M` with everything from N to the end; the client takes its window and goes on.
    const s = setup({ windowBytes: 250_000 });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("ready") || phases(s.events).includes("failed"));
    expect(phases(s.events).at(-1)).toBe("ready");
    expect(server.requests.map((r) => r.range)).toEqual(["bytes=0-249999", "bytes=250000-499999", "bytes=500000-749999", "bytes=750000-999999"]);
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
  });

  test("a body is not drained past its window: a server that ignores the window's end is cancelled once the window is in", async () => {
    // A 206 for `first-`, whatever the request said (the local fake server does the same), delivered one 10 kB chunk per pull.
    const pulled: number[] = [];
    const fetchImpl = ((_url: unknown, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range");
      const offset = Number(/^bytes=(\d+)-/.exec(range ?? "")?.[1] ?? 0);
      const body = A.subarray(offset);
      let sent = 0;
      const idx = pulled.push(0) - 1;
      const stream = new ReadableStream<Uint8Array>({
        pull(c) {
          if (sent >= body.length) return c.close();
          const n = Math.min(10_000, body.length - sent);
          c.enqueue(body.subarray(sent, sent + n));
          sent += n;
          pulled[idx] = sent;
        },
      });
      return Promise.resolve(
        new Response(stream, { status: 206, headers: { "content-length": String(body.length), "content-range": `bytes ${offset}-${A.length - 1}/${A.length}` } }),
      );
    }) as typeof fetch;
    const s = setup({ fetchImpl, base: loopback, windowBytes: 50_000 });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("ready") || phases(s.events).includes("failed"));
    expect(phases(s.events).at(-1)).toBe("ready");
    expect(pulled).toHaveLength(A.length / 50_000);
    // Each response was read for its window plus the chunks a stream pulls ahead, never to its end.
    expect(Math.max(...pulled)).toBeLessThanOrEqual(50_000 + 20_000);
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
  });

  test("a resume from a valid partial asks for the next window and finishes exact", async () => {
    const fake = rangeFake(A);
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback, windowBytes: 300_000 });
    plantPartial(s);
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("ready") || phases(s.events).includes("failed"));
    expect(phases(s.events).at(-1)).toBe("ready");
    expect(fake.calls.map((c) => c.range)).toEqual(["bytes=400000-699999", "bytes=700000-999999"]);
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
  });

  test("a server that ignores Range and answers 200 with the exact length still works, for a fresh download and a resume", async () => {
    const whole = (file: Uint8Array) =>
      rangeFake(file, () => new Response(streamOf(file), { status: 200, headers: { "content-length": String(file.length) } }));
    const fresh = whole(A);
    const s1 = setup({ fetchImpl: fresh.fetchImpl, base: loopback });
    await s1.m.start("turbo");
    await until(() => phases(s1.events).includes("ready") || phases(s1.events).includes("failed"));
    expect(phases(s1.events).at(-1)).toBe("ready");
    expect(fs.readFileSync(s1.m.path("turbo")).equals(Buffer.from(A))).toBe(true);

    const again = whole(A);
    const s2 = setup({ fetchImpl: again.fetchImpl, base: loopback });
    plantPartial(s2);
    await s2.m.start("turbo");
    await until(() => phases(s2.events).includes("ready") || phases(s2.events).includes("failed"));
    expect(phases(s2.events).at(-1)).toBe("ready");
    expect(fs.readFileSync(s2.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
  });
});

describe("R-S10: an answer that is not this file never touches the partial", () => {
  const sameBytes = (s: Setup, head: Uint8Array) => Buffer.from(fs.readFileSync(partialOf(s))).equals(Buffer.from(head));

  async function refused(s: Setup, head: Uint8Array) {
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "network" });
    // The partial is exactly what it was: no byte truncated, none overwritten, none appended.
    expect(sameBytes(s, head)).toBe(true);
    expect(s.verifyCalls).toHaveLength(0);
    expect(await stateOf(s.m, "turbo")).toEqual({ id: "turbo", state: "partial", receivedBytes: head.length });
  }

  test("a 200 whose length is not the model's (an error page) keeps the partial, and the next press resumes it", async () => {
    const reply = () => new Response(streamOf(new TextEncoder().encode("oops!")), { status: 200, headers: { "content-length": "5" } });
    const fake = rangeFake(A, reply);
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback });
    const head = plantPartial(s);
    await refused(s, head);

    // Not poisoned: a good server finishes the very same partial.
    const good = rangeFake(A);
    const s2 = setup({ fetchImpl: good.fetchImpl, base: loopback, dataDir: s.dataDir });
    s.events.length = 0;
    await s2.m.start("turbo");
    await until(() => phases(s2.events).includes("ready") || phases(s2.events).includes("failed"));
    expect(phases(s2.events).at(-1)).toBe("ready");
    expect(good.calls[0]!.range).toBe("bytes=400000-999999");
    expect(fs.readFileSync(s2.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
  });

  test("a 200 that declares a length above the model's keeps a resumable partial; below the model's too", async () => {
    for (const declared of [A.length + 10, A.length - 1]) {
      const reply = () => new Response(streamOf(A), { status: 200, headers: { "content-length": String(declared) } });
      const fake = rangeFake(A, reply);
      const s = setup({ fetchImpl: fake.fetchImpl, base: loopback });
      const head = plantPartial(s);
      await refused(s, head);
    }
  });

  test("a 206 whose Content-Range starts somewhere else is refused and nothing is written (wrong offset)", async () => {
    const reply = ({ offset }: { offset: number }) => {
      const body = A.subarray(offset + 10);
      return new Response(streamOf(body), {
        status: 206,
        headers: { "content-length": String(body.length), "content-range": `bytes ${offset + 10}-${A.length - 1}/${A.length}` },
      });
    };
    const fake = rangeFake(A, reply);
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback });
    const head = plantPartial(s);
    await refused(s, head);
  });

  test("a 206 for a file of another size, with no Content-Range, with a range that ends before it starts, or whose Content-Length disagrees with its range is refused too", async () => {
    const cases: Record<string, (ask: { offset: number; end: number }) => Response> = {
      "another total": ({ offset }) => {
        const body = A.subarray(offset);
        return new Response(streamOf(body), { status: 206, headers: { "content-length": String(body.length), "content-range": `bytes ${offset}-${A.length - 1}/${A.length + 5}` } });
      },
      "no Content-Range": ({ offset }) => new Response(streamOf(A.subarray(offset)), { status: 206, headers: { "content-length": String(A.length - offset) } }),
      "length disagrees": ({ offset }) =>
        new Response(streamOf(A.subarray(offset)), { status: 206, headers: { "content-length": String(A.length - offset - 7), "content-range": `bytes ${offset}-${A.length - 1}/${A.length}` } }),
      // Ends before it starts: taken at its word it wants no bytes, so the same window would be asked for again and again.
      "backwards range": ({ offset }) => new Response(streamOf(A.subarray(offset)), { status: 206, headers: { "content-range": `bytes ${offset}-${offset - 5}/${A.length}` } }),
    };
    expect(Object.keys(cases)).toHaveLength(4);
    for (const [name, reply] of Object.entries(cases)) {
      let asked = 0;
      // A loop of requests ends at the 20th, so it fails the count below instead of hanging the run.
      const fake = rangeFake(A, (ask) => (++asked >= 20 ? new Response(null, { status: 404 }) : reply(ask)));
      const s = setup({ fetchImpl: fake.fetchImpl, base: loopback });
      const head = plantPartial(s);
      await refused(s, head);
      expect(fake.calls, name).toHaveLength(1);
    }
  });

  test("on a fresh download (nothing to protect) a file longer than the catalog's is still model-mismatch and leaves nothing", async () => {
    const reply = () =>
      new Response(streamOf(A), { status: 200, headers: { "content-length": String(A.length + 10) } });
    const fake = rangeFake(A, reply);
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "model-mismatch" });
    expect(fs.existsSync(partialOf(s))).toBe(false);
  });
});

describe("R-S21: the 30 s stall timeout (shortened here) ends a hung download and keeps the partial", () => {
  const abortError = () => new DOMException("aborted", "AbortError");

  test("no response headers within the limit: `network`, the partial is untouched", async () => {
    const fetchImpl = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener("abort", () => rej(abortError()), { once: true });
      })) as typeof fetch;
    const s = setup({ fetchImpl, base: loopback, stallTimeoutMs: 150 });
    const head = plantPartial(s);
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "network" });
    expect(Buffer.from(fs.readFileSync(partialOf(s))).equals(Buffer.from(head))).toBe(true);
    expect((await s.m.status()).find((x) => x.id === "turbo")!.state).toBe("partial");
  });

  test("a body that goes quiet part-way: `network`, the bytes that arrived are kept, and the next press resumes", async () => {
    const fetchImpl = ((_url: unknown, init?: RequestInit) => {
      const signal = init?.signal;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(A.subarray(0, 100_000));
          signal?.addEventListener("abort", () => c.error(abortError()), { once: true });
        },
      });
      return Promise.resolve(new Response(body, { status: 206, headers: { "content-length": String(A.length), "content-range": `bytes 0-${A.length - 1}/${A.length}` } }));
    }) as typeof fetch;
    const s = setup({ fetchImpl, base: loopback, stallTimeoutMs: 150 });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "network" });
    expect(fs.statSync(partialOf(s)).size).toBe(100_000);
    expect(await stateOf(s.m, "turbo")).toEqual({ id: "turbo", state: "partial", receivedBytes: 100_000 });

    const good = rangeFake(A);
    const s2 = setup({ fetchImpl: good.fetchImpl, base: loopback, dataDir: s.dataDir });
    await s2.m.start("turbo");
    await until(() => phases(s2.events).includes("ready"));
    expect(good.calls[0]!.range).toMatch(/^bytes=100000-/);
  });

  test("positive control: a body that takes several times the limit in all, but never goes quiet for the limit, is not aborted", async () => {
    let requests = 0;
    const fetchImpl = ((_url: unknown, init?: RequestInit) => {
      requests += 1;
      const range = new Headers(init?.headers).get("range");
      const offset = Number(/^bytes=(\d+)-/.exec(range ?? "")?.[1] ?? 0);
      const end = Math.min(Number(/-(\d+)$/.exec(range ?? "")?.[1] ?? A.length - 1), A.length - 1);
      const body = A.subarray(offset, end + 1);
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          // Like the real fetch: an aborted request errors its body.
          init?.signal?.addEventListener("abort", () => c.error(abortError()), { once: true });
        },
        async pull(c) {
          if (sent >= body.length) return c.close();
          await sleep(45); // 40 chunks: about 1.8 s in all
          const n = Math.min(25_000, body.length - sent);
          c.enqueue(body.subarray(sent, sent + n));
          sent += n;
        },
      });
      return Promise.resolve(new Response(stream, { status: 206, headers: { "content-length": String(body.length), "content-range": `bytes ${offset}-${end}/${A.length}` } }));
    }) as typeof fetch;
    const s = setup({ fetchImpl, base: loopback, stallTimeoutMs: 1000 });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("ready") || phases(s.events).includes("failed"), 15_000);
    expect(phases(s.events).at(-1)).toBe("ready");
    // `ready` alone proves nothing here: an aborted try is retried from where it stopped and still ends `ready`.
    expect(requests).toBe(1);
  }, 20_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// R2-S6 (a 200 or 416 with a partial on disk never touches it) and R2-S7 (a window is retried on a transient error). The retry
// delay is shortened through `retryBaseMs`; the cap is `DICTATION_DOWNLOAD_LIMITS.windowRetries` retries after the first try.
// ---------------------------------------------------------------------------------------------------------------------

describe("R2-S6: a 200 with no declared length, or a stray 416, never truncates or overwrites a partial", () => {
  const sameBytes = (s: Setup, head: Uint8Array) => Buffer.from(fs.readFileSync(partialOf(s))).equals(Buffer.from(head));
  const chunkedErrorPage = () => new Response(streamOf(new TextEncoder().encode("<html>bad gateway</html>")), { status: 200 });
  const tries = DICTATION_DOWNLOAD_LIMITS.windowRetries + 1;

  test("a 200 with no Content-Length over a partial keeps every byte, retries the window up to the cap, and ends `network`", async () => {
    const fake = rangeFake(A, chunkedErrorPage);
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback });
    const head = plantPartial(s);
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "network" });
    expect(sameBytes(s, head)).toBe(true);
    expect(fake.calls).toHaveLength(tries);
    expect(s.verifyCalls).toHaveLength(0);
    expect(await stateOf(s.m, "turbo")).toEqual({ id: "turbo", state: "partial", receivedBytes: head.length });
  });

  test("one such 200 in the middle is retried and the download completes from the partial, exact", async () => {
    let n = 0;
    const fake = rangeFake(A, () => (++n === 1 ? chunkedErrorPage() : null));
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback, windowBytes: 300_000 });
    plantPartial(s);
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(phases(s.events).at(-1)).toBe("ready");
    expect(fake.calls.map((c) => c.range)).toEqual(["bytes=400000-699999", "bytes=400000-699999", "bytes=700000-999999"]);
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
  });

  test("a stray 416 over a partial keeps it, asks again with a Range (never without), and ends `network` at the cap", async () => {
    const fake = rangeFake(A, () => new Response(null, { status: 416 }));
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback });
    const head = plantPartial(s);
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "network" });
    expect(sameBytes(s, head)).toBe(true);
    expect(fake.calls).toHaveLength(tries);
    expect(fake.calls.every((c) => c.range === "bytes=400000-999999")).toBe(true);
  });

  test("a 416 once, then a good answer: the partial is kept and the download completes with Range requests only", async () => {
    let n = 0;
    const fake = rangeFake(A, () => (++n === 1 ? new Response(null, { status: 416 }) : null));
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback });
    plantPartial(s);
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(phases(s.events).at(-1)).toBe("ready");
    expect(fake.calls.every((c) => c.range !== null)).toBe(true);
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
  });

  test("the fake server obeys what a real host does: a whole-file 200 declares its Content-Length, so a resume from a server that ignores Range works end to end", async () => {
    setMode({ kind: "ignore-range" });
    const res = await fetch(`${server.base}/a.bin`, { headers: { Range: "bytes=10-" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(A.length));
    await res.body?.cancel();
    const s = setup();
    const head = plantPartial(s);
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(phases(s.events).at(-1)).toBe("ready");
    expect(head.length).toBeGreaterThan(0);
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
  });

  test("previously working: a fresh download from a server that ignores Range and sends no length is still accepted (nothing to protect)", async () => {
    const fake = rangeFake(A, () => new Response(streamOf(A), { status: 200 }));
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(phases(s.events).at(-1)).toBe("ready");
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// R5-S4: an answer that never said it was this file (a 200 with no declared length) is not the start of the model, whatever it
// carries. And R5-N6: `remove` holds a claim while it deletes. Everything the old code accepted stays accepted (the inputs that
// worked before are the existing tests of R-S10, R2-S6 and R3-S1 above, plus the smallest and largest sizes here).
// ---------------------------------------------------------------------------------------------------------------------

describe("R5-S4: an undeclared-length 200 that ends short is not resumable", () => {
  const tries = DICTATION_DOWNLOAD_LIMITS.windowRetries + 1;
  const html = new TextEncoder().encode("<html>proxy: please log in</html>");
  const chunkedPage = () => new Response(streamOf(html), { status: 200 });
  const abortError = () => new DOMException("aborted", "AbortError");
  const partialSize = (s: Setup): number => (fs.existsSync(partialOf(s)) ? fs.statSync(partialOf(s)).size : -1);

  test("a company proxy's page first, then the right server: the next window asks from 0, the file is exact and verifies (it used to end model-mismatch)", async () => {
    let n = 0;
    const fake = rangeFake(A, () => (++n === 1 ? chunkedPage() : null));
    const sizesAtAsk: number[] = [];
    let s!: Setup;
    const watched = ((url: unknown, init?: RequestInit) => {
      sizesAtAsk.push(partialSize(s));
      return fake.fetchImpl(url as string, init);
    }) as typeof fetch;
    s = setup({ fetchImpl: watched, base: loopback });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(phases(s.events).at(-1)).toBe("ready");
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
    expect(fake.calls.map((c) => c.range)).toEqual([`bytes=0-${A.length - 1}`, `bytes=0-${A.length - 1}`]);
    // Between the page and the next ask the file held nothing of it.
    expect(sizesAtAsk[1]).toBe(0);
    expect(s.verifyCalls).toHaveLength(1);
  });

  test("a proxy that always answers its page ends `network` at the cap and leaves an empty partial, never its page", async () => {
    const fake = rangeFake(A, chunkedPage);
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "network" });
    expect(fake.calls).toHaveLength(tries);
    expect(fake.calls.every((c) => c.range === `bytes=0-${A.length - 1}`)).toBe(true);
    expect(partialSize(s)).toBe(0);
    expect(s.verifyCalls).toHaveLength(0);
    expect(await stateOf(s.m, "turbo")).toEqual({ id: "turbo", state: "absent", receivedBytes: 0 });
  });

  test("a connection that drops in the middle of an undeclared 200 starts over from 0 too (the bytes it sent never said whose they were)", async () => {
    let n = 0;
    const fake = rangeFake(A, () => {
      if (++n > 1) return null;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(A.subarray(0, 50_000));
          // Later, so the bytes already queued are read first (an errored stream throws its queue away).
          setTimeout(() => c.error(new Error("connection reset")), 30);
        },
      });
      return new Response(body, { status: 200 });
    });
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(phases(s.events).at(-1)).toBe("ready");
    expect(fake.calls.map((c) => c.range)).toEqual([`bytes=0-${A.length - 1}`, `bytes=0-${A.length - 1}`]);
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
  });

  test("a cancel in the middle of an undeclared 200 leaves nothing of it: the next press starts from 0", async () => {
    const junk = new Uint8Array(100_000).fill(0xab);
    const fetchImpl = ((_url: unknown, init?: RequestInit) => {
      const signal = init?.signal;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(junk);
          signal?.addEventListener("abort", () => c.error(abortError()), { once: true });
        },
      });
      return Promise.resolve(new Response(body, { status: 200 }));
    }) as typeof fetch;
    const s = setup({ fetchImpl, base: loopback });
    await s.m.start("turbo");
    await until(() => (stateOfSync(s) ?? 0) >= 100_000, 8000);
    await s.m.cancel("turbo");
    expect(s.events.at(-1)).toMatchObject({ phase: "cancelled" });
    expect(partialSize(s)).toBe(0);

    const good = rangeFake(A);
    const s2 = setup({ fetchImpl: good.fetchImpl, base: loopback, dataDir: s.dataDir });
    await s2.m.start("turbo");
    await until(() => phases(s2.events).includes("ready") || phases(s2.events).includes("failed"));
    expect(phases(s2.events).at(-1)).toBe("ready");
    expect(good.calls[0]!.range).toBe(`bytes=0-${A.length - 1}`);
  });

  /** The partial's size as the file system says, while the download is running. */
  const stateOfSync = (s: Setup): number | null => (fs.existsSync(partialOf(s)) ? fs.statSync(partialOf(s)).size : null);

  test("still accepted: a COMPLETE undeclared 200 on a fresh download, for the smallest model (1 byte) and the catalog's own size", async () => {
    const one = new Uint8Array([7]);
    const tiny: DictationModel = { id: "turbo", label: "tiny", file: "t.bin", bytes: 1, sha256: sha(one), licence: "MIT" };
    const f1 = rangeFake(one, () => new Response(streamOf(one), { status: 200 }));
    const s1 = setup({ fetchImpl: f1.fetchImpl, base: loopback, catalog: [tiny] });
    await s1.m.start("turbo");
    await until(() => phases(s1.events).includes("failed") || phases(s1.events).includes("ready"));
    expect(phases(s1.events).at(-1)).toBe("ready");
    expect(f1.calls).toHaveLength(1);
    expect([...fs.readFileSync(s1.m.path("turbo"))]).toEqual([7]);

    const f2 = rangeFake(A, () => new Response(streamOf(A, 65_536), { status: 200 }));
    const s2 = setup({ fetchImpl: f2.fetchImpl, base: loopback });
    await s2.m.start("turbo");
    await until(() => phases(s2.events).includes("failed") || phases(s2.events).includes("ready"));
    expect(phases(s2.events).at(-1)).toBe("ready");
    expect(f2.calls).toHaveLength(1);
  });

  test("still refused: an undeclared 200 of the model's size plus one byte is model-mismatch and leaves nothing; an empty one is retried from 0", async () => {
    const over = new Uint8Array(A.length + 1).fill(3);
    const f1 = rangeFake(A, () => new Response(streamOf(over), { status: 200 }));
    const s1 = setup({ fetchImpl: f1.fetchImpl, base: loopback });
    await s1.m.start("turbo");
    await until(() => phases(s1.events).includes("failed") || phases(s1.events).includes("ready"));
    expect(s1.events.at(-1)).toMatchObject({ phase: "failed", error: "model-mismatch" });
    expect(fs.existsSync(partialOf(s1))).toBe(false);
    expect(s1.verifyCalls).toHaveLength(0);

    let n = 0;
    const f2 = rangeFake(A, () => (++n === 1 ? new Response(streamOf(new Uint8Array(0)), { status: 200 }) : null));
    const s2 = setup({ fetchImpl: f2.fetchImpl, base: loopback });
    await s2.m.start("turbo");
    await until(() => phases(s2.events).includes("failed") || phases(s2.events).includes("ready"));
    expect(phases(s2.events).at(-1)).toBe("ready");
    expect(f2.calls.map((c) => c.range)).toEqual([`bytes=0-${A.length - 1}`, `bytes=0-${A.length - 1}`]);
  });

  test("an undeclared 200 over a partial is still retried and never written (R2-S6), even after a declared 200 reset `received` to 0", async () => {
    // A 200 that declares the exact length but sends nothing resets `received` to 0 while the 400 kB stay on disk. The next answer is a
    // chunked page: with `received` as the test it would be written over the partial and then truncated away.
    let n = 0;
    const fake = rangeFake(A, () => {
      n++;
      if (n === 1) return new Response(streamOf(new Uint8Array(0)), { status: 200, headers: { "content-length": String(A.length) } });
      if (n <= 3) return chunkedPage();
      return null;
    });
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback });
    const head = plantPartial(s);
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(phases(s.events).at(-1)).toBe("ready");
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
    expect(head.length).toBe(400_000);
    // The page was refused at the door (no byte of it touched the partial), so the good answer could resume.
    expect(fake.calls).toHaveLength(4);
  });

  test("refuse() protects what is on disk, not what this try has received: a 200 that reset `received` to 0 cannot turn a longer-file answer into a delete of 400 kB", async () => {
    let n = 0;
    const fake = rangeFake(A, () => {
      n++;
      if (n === 1) return new Response(streamOf(new Uint8Array(0)), { status: 200, headers: { "content-length": String(A.length) } });
      return new Response(streamOf(A), { status: 200, headers: { "content-length": String(A.length + 10) } });
    });
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback });
    const head = plantPartial(s);
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "network" });
    expect(Buffer.from(fs.readFileSync(partialOf(s))).equals(Buffer.from(head))).toBe(true);
    expect(s.verifyCalls).toHaveLength(0);
  });
});

describe("R5-N6: remove holds a claim while it deletes", () => {
  test("a Download pressed while the removal is still deleting waits for it: removed, then downloading, then ready (it used to end `ready` first and `removed` last)", async () => {
    const s = setup();
    fs.mkdirSync(s.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(s.dir, "b.bin.partial"), B.slice(0, 100_000), { mode: 0o600 });
    const realRm = fsp.rm;
    // Only the removal of the partial is slowed: the window in which a Download used to slip in.
    fsp.rm = (async (p: Parameters<typeof fsp.rm>[0], o?: Parameters<typeof fsp.rm>[1]) => {
      if (String(p).endsWith("b.bin.partial")) await sleep(300);
      return realRm.call(fsp, p, o);
    }) as typeof fsp.rm;
    try {
      const removal = s.m.remove("small");
      await sleep(30);
      await s.m.start("small");
      await removal;
      await until(() => phases(s.events, "small").includes("failed") || phases(s.events, "small").includes("ready"));
      await sleep(50);
    } finally {
      fsp.rm = realRm;
    }
    const seen = phases(s.events, "small");
    expect(seen.at(-1)).toBe("ready");
    expect(seen.indexOf("removed")).toBeGreaterThanOrEqual(0);
    expect(seen.indexOf("removed")).toBeLessThan(seen.indexOf("ready"));
    expect(fs.readFileSync(s.m.path("small")).equals(Buffer.from(B))).toBe(true);
    expect(await stateOf(s.m, "small")).toEqual({ id: "small", state: "ready", receivedBytes: B.length });
  });

  test("a second removal and a cancel while one removal runs are harmless and idempotent", async () => {
    const s = setup();
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("ready"));
    await Promise.all([s.m.remove("small"), s.m.remove("small"), s.m.cancel("small")]);
    expect(await stateOf(s.m, "small")).toEqual({ id: "small", state: "absent", receivedBytes: 0 });
    await s.m.start("small");
    await until(() => phases(s.events, "small").at(-1) === "ready");
    expect(await s.m.isReady("small")).toBe(true);
  });
});

describe("R2-S7: a transient error on one window is retried (capped, with backoff), a permanent one is not", () => {
  const tries = DICTATION_DOWNLOAD_LIMITS.windowRetries + 1;
  const WINDOW = 28_572; // 35 windows for the 1 MB file

  test("one 503 in the middle of 35 windows: the download completes and exactly that window is asked twice", async () => {
    let n = 0;
    const fake = rangeFake(A, () => (++n === 17 ? new Response(null, { status: 503 }) : null));
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback, windowBytes: WINDOW });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(phases(s.events).at(-1)).toBe("ready");
    const windows = Math.ceil(A.length / WINDOW);
    expect(windows).toBe(35);
    expect(fake.calls).toHaveLength(windows + 1);
    expect(fake.calls[17]!.range).toBe(fake.calls[16]!.range);
    expect(fake.calls[18]!.range).not.toBe(fake.calls[17]!.range);
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
    expect(s.verifyCalls).toHaveLength(1);
  });

  test("a reset connection (fetch rejects) on one window is retried the same way", async () => {
    let n = 0;
    const real = rangeFake(A);
    const fetchImpl = ((url: unknown, init?: RequestInit) => (++n === 3 ? Promise.reject(new TypeError("fetch failed")) : real.fetchImpl(url as string, init))) as typeof fetch;
    const s = setup({ fetchImpl, base: loopback, windowBytes: 100_000 });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(phases(s.events).at(-1)).toBe("ready");
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
  });

  test("a body that ends early or errors part-way resumes the same window from the bytes that arrived", async () => {
    let n = 0;
    const fake = rangeFake(A, ({ offset, end }) => {
      n++;
      if (n !== 2 && n !== 4) return null;
      const body = A.subarray(offset, offset + 30_000);
      const headers = { "content-length": String(end - offset + 1), "content-range": `bytes ${offset}-${end}/${A.length}` };
      const stream =
        n === 2
          ? streamOf(body)
          : new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(body);
                setTimeout(() => c.error(new TypeError("connection reset")), 30);
              },
            });
      return new Response(stream, { status: 206, headers });
    });
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback, windowBytes: 100_000 });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(phases(s.events).at(-1)).toBe("ready");
    expect(fake.calls[2]!.range).toBe("bytes=130000-229999");
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
  });

  // R3-S1: the retry count starts over only for bytes past the furthest offset this job has reached. A proxy that strips Range and
  // cuts every whole-file 200 at the same byte writes the same bytes again on every try; that is no progress.
  test("R3-S1: a server that ignores Range, declares the exact length and always drops at the same byte ends `network` at the cap, partial kept", async () => {
    const CUT = 200_000;
    let calls = 0;
    const fake = rangeFake(A, () => {
      calls++;
      // A runaway loop (the bug) must still end the test: after 30 tries the host goes dead.
      if (calls > 30) return new Response(null, { status: 503 });
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(A.subarray(0, CUT));
          c.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-length": String(A.length) } });
    });
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "network" });
    expect(calls).toBe(tries);
    expect(fs.statSync(partialOf(s)).size).toBe(CUT);
    expect(await stateOf(s.m, "turbo")).toEqual({ id: "turbo", state: "partial", receivedBytes: CUT });
  });

  test("R3-S1: the same with a 400 kB partial on disk: a 200 cut at 200 kB rewrites bytes the job already had, so it is no progress either", async () => {
    let calls = 0;
    const fake = rangeFake(A, () => {
      calls++;
      if (calls > 30) return new Response(null, { status: 503 });
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(A.subarray(0, 200_000));
          c.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-length": String(A.length) } });
    });
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback });
    const head = plantPartial(s);
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "network" });
    expect(calls).toBe(tries);
    expect(fs.statSync(partialOf(s)).size).toBe(head.length);
  });

  test("R3-S1 (still works): a server that ignores Range and drops at a LATER byte each time keeps going, and a flaky 206 link that moves never hits the cap", async () => {
    let calls = 0;
    const fake = rangeFake(A, () => {
      calls++;
      if (calls > 30) return new Response(null, { status: 503 });
      const cut = 150_000 * calls; // the 200s go further every time: real progress
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(A.subarray(0, Math.min(cut, A.length)));
          c.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-length": String(A.length) } });
    });
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(phases(s.events).at(-1)).toBe("ready");
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
  });

  test("a window that keeps failing ends `network` after the cap, with the partial kept and resumable", async () => {
    const real = rangeFake(A);
    let calls = 0;
    const fetchImpl = ((url: unknown, init?: RequestInit) => {
      calls++;
      const range = new Headers(init?.headers).get("range");
      return Number(/^bytes=(\d+)-/.exec(range ?? "")?.[1]) >= 200_000 ? Promise.resolve(new Response(null, { status: 503 })) : real.fetchImpl(url as string, init);
    }) as typeof fetch;
    const s = setup({ fetchImpl, base: loopback, windowBytes: 100_000 });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "network" });
    expect(calls).toBe(2 + tries);
    expect(fs.statSync(partialOf(s)).size).toBe(200_000);
    expect(s.verifyCalls).toHaveLength(0);
    expect(await stateOf(s.m, "turbo")).toEqual({ id: "turbo", state: "partial", receivedBytes: 200_000 });
  });

  test("the failure count resets when bytes arrive: more short bodies in a row than the cap still complete", async () => {
    const fake = rangeFake(A, ({ offset, end }) => {
      const body = A.subarray(offset, offset + 10_000);
      return new Response(streamOf(body), { status: 206, headers: { "content-length": String(end - offset + 1), "content-range": `bytes ${offset}-${end}/${A.length}` } });
    });
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback, windowBytes: 500_000 });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"), 15_000);
    expect(phases(s.events).at(-1)).toBe("ready");
    expect(fake.calls.length).toBe(A.length / 10_000);
    expect(fake.calls.length).toBeGreaterThan(tries);
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
  });

  test.each([408, 425, 429, 500, 502, 504, 599])("a %i once is asked again, and the download completes", async (status) => {
    let n = 0;
    const fake = rangeFake(A, () => (++n === 1 ? new Response("busy", { status }) : null));
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(phases(s.events).at(-1)).toBe("ready");
    expect(fake.calls.map((c) => c.range)).toEqual([fake.calls[0]!.range, fake.calls[0]!.range]);
  });

  test.each([400, 401, 403, 404, 410, 451])("a %i is permanent: one request, `network`, no retry", async (status) => {
    const fake = rangeFake(A, () => new Response("nope", { status }));
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "network" });
    expect(fake.calls).toHaveLength(1);
  });

  test("a hash mismatch after the last window is permanent: one verify, the partial is deleted, no new request", async () => {
    const wrong = new Uint8Array(A);
    wrong[500_000] = wrong[500_000]! ^ 0xff;
    const fake = rangeFake(wrong);
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback });
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed") || phases(s.events).includes("ready"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "model-mismatch" });
    expect(s.verifyCalls).toHaveLength(1);
    expect(fake.calls).toHaveLength(1);
    expect(fs.existsSync(partialOf(s))).toBe(false);
  });

  test("a cancel during the backoff stops at once: no further request, `cancelled`, the partial kept", async () => {
    const fake = rangeFake(A, ({ offset }) => (offset >= 100_000 ? new Response(null, { status: 503 }) : null));
    const s = setup({ fetchImpl: fake.fetchImpl, base: loopback, windowBytes: 100_000, retryBaseMs: 60_000 });
    await s.m.start("turbo");
    await until(() => fake.calls.length >= 2);
    await sleep(50);
    const before = fake.calls.length;
    const t0 = Date.now();
    await s.m.cancel("turbo");
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(phases(s.events).at(-1)).toBe("cancelled");
    await sleep(100);
    expect(fake.calls).toHaveLength(before);
    expect(phases(s.events)).not.toContain("failed");
    expect(fs.statSync(partialOf(s)).size).toBe(100_000);
    // A new press resumes it.
    const good = rangeFake(A);
    const s2 = setup({ fetchImpl: good.fetchImpl, base: loopback, dataDir: s.dataDir });
    await s2.m.start("turbo");
    await until(() => phases(s2.events).includes("ready"));
    expect(good.calls[0]!.range).toMatch(/^bytes=100000-/);
  });
});

describe("R-N6: `failed` and `ready` are announced after the job has left the map", () => {
  test("a status read made inside the listener never says downloading or verifying", async () => {
    const seen: { phase: string; state: string | undefined }[] = [];
    const pending: Promise<void>[] = [];
    let mm: DictationModels | null = null;
    setMode({ kind: "status", status: 503 });
    const s = setup({
      emit: (e) => {
        if (e.modelId !== "turbo" || (e.phase !== "failed" && e.phase !== "ready")) return;
        // `status()` reads the job map before its first await, so this is the state at the moment of the announcement.
        pending.push(mm!.status().then((all) => void seen.push({ phase: e.phase, state: all.find((x) => x.id === "turbo")?.state })));
      },
    });
    mm = s.m;
    await s.m.start("turbo");
    await until(() => pending.length > 0);
    await Promise.all(pending);
    expect(seen).toEqual([{ phase: "failed", state: "absent" }]);

    setMode({ kind: "normal" });
    seen.length = 0;
    pending.length = 0;
    await s.m.start("turbo");
    await until(() => pending.length > 0);
    await Promise.all(pending);
    expect(seen).toEqual([{ phase: "ready", state: "ready" }]);
  });

  test("a listener that retries the moment it hears `failed` really starts a new download", async () => {
    // A 404 is permanent, so `failed` comes after exactly one request (a 503 would be retried first, R2-S7).
    setMode({ kind: "status", status: 404 });
    let retried = false;
    let mm: DictationModels | null = null;
    const got: DictationModelEvent[] = [];
    const s = setup({
      emit: (e) => {
        got.push(e);
        if (e.modelId === "turbo" && e.phase === "failed" && !retried) {
          retried = true;
          setMode({ kind: "normal" });
          void mm!.start("turbo");
        }
      },
    });
    mm = s.m;
    await s.m.start("turbo");
    await until(() => phases(got).includes("ready"));
    expect(server.requests).toHaveLength(2);
  });
});
