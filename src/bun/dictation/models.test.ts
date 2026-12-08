// The dictation model manager against a local HTTP server that plays Hugging Face
// (docs/plans/agetor-whisper.md §4.4, TT2): resume, a server that ignores Range, extra and wrong bytes,
// free-disk refusal, cancel, remove, symlinks, redirects and the two seams. The catalog is replaced by two small
// files (the manager takes a `catalog` dependency for exactly this); the real catalog is used only to check the URL.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DICTATION_MODELS, DICTATION_MODEL_BASE, type DictationModel, type DictationModelId } from "../../shared/dictation.ts";
import { startFakeModelServer, type FakeModelMode, type FakeModelServer } from "../fixtures/dictation/stub-helper.ts";
import { createDictationModels, DictationModelError, type DictationModelEvent, type DictationModels, type DictationModelsDeps } from "./models.ts";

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

  test("one GET without Range, asking for the file by the catalog's name, with no cookies or credentials", async () => {
    const s = setup();
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("ready"));
    expect(server.requests).toHaveLength(1);
    const req = server.requests[0]!;
    expect(req.path).toBe("/a.bin");
    expect(req.range).toBeNull();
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
    await until(() => phases(s.events).includes("failed"));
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

  test("a redirect to plain http on another host is refused and the body is never read", async () => {
    setMode({ kind: "redirect-to", location: "http://example.com/b.bin" });
    const s = setup();
    await s.m.start("small");
    await until(() => phases(s.events, "small").includes("failed"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "network" });
    expect(server.requests).toHaveLength(1);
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
  test("a drop keeps the .partial (status `partial`, error `network`), and the next press resumes with a Range request", async () => {
    setMode({ kind: "drop" });
    const s = setup();
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed"));
    expect(s.events.find((e) => e.phase === "failed")).toMatchObject({ error: "network" });
    const size = fs.statSync(partialOf(s)).size;
    expect(size).toBeGreaterThan(0);
    expect(size).toBeLessThan(A.length);
    expect(await stateOf(s.m, "turbo")).toEqual({ id: "turbo", state: "partial", receivedBytes: size });
    expect(await s.m.isReady("turbo")).toBe(false);

    server.resetRequests();
    s.events.length = 0;
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("ready"));
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.range).toBe(`bytes=${size}-`);
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
  });

  test("a reset connection (the stream errors, not just ends) is `network` too, and resumes the same way", async () => {
    setMode({ kind: "drop", afterBytes: 200_000, hard: true });
    const s = setup();
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed"));
    expect(s.events.at(-1)).toMatchObject({ phase: "failed", error: "network" });
    const size = fs.statSync(partialOf(s)).size;
    expect(size).toBeGreaterThan(0);
    expect(size).toBeLessThan(A.length);
    s.events.length = 0;
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("ready"));
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
  });

  test("a 200 answer to a Range request starts over: the file is still exact", async () => {
    setMode({ kind: "drop" });
    const s = setup();
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed"));
    setMode({ kind: "ignore-range" });
    server.resetRequests();
    s.events.length = 0;
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("ready"));
    expect(server.requests[0]!.range).not.toBeNull();
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);
    expect(s.verifyCalls).toHaveLength(1);
  });

  test("a 416 restarts once without Range; a second 416 gives up with `network`", async () => {
    setMode({ kind: "drop" });
    const s = setup();
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("failed"));
    setMode({ kind: "416" });
    server.resetRequests();
    s.events.length = 0;
    await s.m.start("turbo");
    await until(() => phases(s.events).includes("ready"));
    expect(server.requests.map((r) => r.range !== null)).toEqual([true, false]);
    expect(fs.readFileSync(s.m.path("turbo")).equals(Buffer.from(A))).toBe(true);

    setMode({ kind: "drop" });
    const s2 = setup();
    await s2.m.start("turbo");
    await until(() => phases(s2.events).includes("failed"));
    setMode({ kind: "416-always" });
    server.resetRequests();
    s2.events.length = 0;
    await s2.m.start("turbo");
    await until(() => phases(s2.events).includes("failed"));
    expect(s2.events.at(-1)).toMatchObject({ phase: "failed", error: "network" });
    expect(server.requests).toHaveLength(2);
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
    expect(server.requests[0]!.range).toBe("bytes=400000-");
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
    expect(server.requests[0]!.range).toMatch(/^bytes=\d+-$/);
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
    expect(server.requests[0]!.range).toBeNull();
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
