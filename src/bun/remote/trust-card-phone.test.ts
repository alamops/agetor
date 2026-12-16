// POSIX-only test suite (POSIX paths in the card text).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// 7.3 "Phone": the folder-trust card (docs/plans/agent-host-claude-sdk.md, T43/T71) is answered from a phone with a signed decision, and
// ONLY the card Agetor registered under the id `trustCardId(runId)` derives. The rows "Trust" and "Don't trust" are not a phone's answer on
// any other card (an agent's form or plan that echoes the title and a path, a permission card, a card with another id), and free text is
// not an answer at all. The real live lookups, the real content sources and the real router run here; only the served handlers are stubs.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { p256 } from "@noble/curves/nist.js";
import { toHex } from "@agetor/remote-protocol/bytes";
import { decisionBytes, type DecisionPayload } from "@agetor/remote-protocol/decision";
import { signEs256 } from "@agetor/remote-protocol/es256";
import { allRemoteRoutes } from "../route-policy.ts";
import type { ServedRoutes } from "../route-table.ts";
import { rmTestDataDir, snapshotTestEnv } from "../test-data-dir.ts";
import { createDecisions } from "./decisions.ts";
import { createLiveContentSources } from "./content-hash.ts";
import { createIdempotency, type IdempotencyStore } from "./idempotency.ts";
import { RateLimiter } from "./rate-limit.ts";
import { createLiveLookups, createRouter, type RouteRequest } from "./router.ts";
import type { ContentTarget, DevicePrincipal } from "./types.ts";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agt-trust-card-phone-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]);
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = mkdtempSync(path.join(tmpdir(), "agt-trust-card-home-"));
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(path.join(tmpdir(), "agt-trust-card-claude-"));
process.env.CODEX_HOME = mkdtempSync(path.join(tmpdir(), "agt-trust-card-codex-"));

const approveSk = p256.utils.randomSecretKey();
const sessionHash = new Uint8Array(32).fill(7);
const TASK = "t-trust";
const RUN = "run-trust-1";
const FOLDER = "/Users/me/projects/api";

let interactions: typeof import("../interactions.ts");
let claudeCards: typeof import("../claude-cards.ts");
let tmuxChoice: typeof import("../../shared/tmux-choice-class.ts");
const open: string[] = [];

beforeAll(async () => {
  interactions = await import("../interactions.ts");
  claudeCards = await import("../claude-cards.ts");
  tmuxChoice = await import("../../shared/tmux-choice-class.ts");
});
afterEach(() => {
  for (const id of open.splice(0)) interactions.answerTmuxPrompt(id, { key: "__external__" });
});
afterAll(() => {
  rmTestDataDir(DATA_DIR);
  restoreEnv();
});

const principal = (level: DevicePrincipal["level"] = "respond"): DevicePrincipal => ({
  kind: "device", deviceId: "ef".repeat(16), deviceName: "Ana's iPhone", level, sessionId: "s-trust", sessionHash, approvePub: p256.getPublicKey(approveSk, false),
});

/** The trust card as the orchestrator registers it (`claudeTrustGrantFor`): the derived id, the text and the two rows. */
function registerTrustCard(): string {
  const id = claudeCards.trustCardId(RUN);
  interactions.registerTmuxPrompt({
    taskId: TASK, runId: RUN, paneText: tmuxChoice.claudeTrustPromptText([FOLDER]),
    choices: [{ key: "1", label: tmuxChoice.CLAUDE_TRUST_LABEL_TRUST }, { key: "2", label: tmuxChoice.CLAUDE_TRUST_LABEL_DONT_TRUST }],
    fingerprint: `trust:${RUN}`, hostCard: { id },
  });
  open.push(id);
  return id;
}

/** A card an agent could shape: the trust card's exact text and rows under an id of its own. */
function registerLookalike(): string {
  const { id } = interactions.registerTmuxPrompt({
    taskId: TASK, runId: "run-agent-form", paneText: tmuxChoice.claudeTrustPromptText([FOLDER]),
    choices: [{ key: "1", label: "Trust" }, { key: "2", label: "Don't trust" }], fingerprint: "lookalike",
  });
  open.push(id);
  return id;
}

function rig() {
  const calls: Array<{ route: string; params: Record<string, string>; body: unknown }> = [];
  const served: ServedRoutes = {};
  for (const r of allRemoteRoutes()) {
    const h = async (req: Request & { params: Record<string, string> }) => {
      calls.push({ route: `${req.method} ${r.route}`, params: req.params, body: await req.json().catch(() => null) });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const cur = served[r.route];
    served[r.route] = typeof cur === "object" ? { ...cur, [r.method]: h } : { [r.method]: h };
  }
  const rows = new Map<string, Parameters<IdempotencyStore["put"]>[0]>();
  const store: IdempotencyStore = {
    get: async (d, k) => rows.get(`${d}${k}`) ?? null,
    put: async (row) => (rows.has(`${row.deviceId}${row.idemKey}`) ? false : (rows.set(`${row.deviceId}${row.idemKey}`, row), true)),
    prune: async () => 0,
  };
  const now = () => 1_800_000_000_000;
  const decisions = createDecisions({ sources: createLiveContentSources(), now });
  const audit: Array<Record<string, unknown>> = [];
  const router = createRouter({
    limiter: new RateLimiter(now),
    idempotency: createIdempotency(store, now),
    decisions,
    audit: {
      attempt: async (a) => (audit.push({ kind: "attempt", ...a }), audit.length),
      result: async (seq, code) => void audit.push({ kind: "result", seq, code }),
      event: async (action) => (audit.push({ kind: "event", action }), { seq: 0, hash: "" }),
      refusal: async (_d, code) => (audit.push({ kind: "refusal", code }), true),
    },
    // The live card lookup (what `trustCard` is derived from); the task lookups need no database row for these routes.
    lookups: { ...createLiveLookups(), taskKind: async () => "claude-code", task: async () => ({ agent: "claude-code", mode: "plan" }) },
    routes: () => served,
    now,
  });
  let n = 0;
  const call = (p: DevicePrincipal, req: Partial<RouteRequest> & { path: string }) => router.invoke(p, { method: "POST", query: null, body: null, idem: toHex(new Uint8Array(16).fill(++n)), decision: null, ...req });
  const sign = async (p: DevicePrincipal, target: ContentTarget, route: string, decision: DecisionPayload["decision"] = "allow-once") => {
    const issued = await decisions.issueChallenge(p, target);
    const payload: DecisionPayload = {
      v: 1, kind: "decision", deviceId: p.deviceId, sessionHash: toHex(sessionHash), challenge: issued.challenge, route, target: target as DecisionPayload["target"],
      contentHash: issued.contentHash, decision, comment: null, ts: now(),
    };
    return { payload, sig: toHex(signEs256(approveSk, decisionBytes(payload))) };
  };
  return { call, calls, sign, decisions, audit };
}

const json = (r: { body: Uint8Array }) => JSON.parse(new TextDecoder().decode(r.body)) as Record<string, unknown>;
const answer = (id: string) => `/tmux-prompts/${id}/answer`;

describe.skipIf(AGETOR_WINDOWS_SKIP)("the phone answers the folder-trust card Agetor registered", () => {
  test("the live lookup marks only the card under the derived id as the trust card", async () => {
    const trust = registerTrustCard();
    const fake = registerLookalike();
    const lookups = createLiveLookups();
    expect(await lookups.tmuxPrompt(trust)).toMatchObject({ taskId: TASK, trustCard: true });
    expect(await lookups.tmuxPrompt(fake)).toMatchObject({ taskId: TASK, trustCard: false });
    expect(await lookups.tmuxPrompt("no-such-card")).toBeNull();
  });

  test("\"Trust\" is a SIGNED decision: no signature is refused, a signature over the card's content passes to the handler", async () => {
    const id = registerTrustCard();
    const r = rig();
    const p = principal();
    const noSig = await r.call(p, { path: answer(id), body: { key: "1" } });
    expect(noSig.status).toBe(403);
    expect(json(noSig)).toMatchObject({ code: "signature" });
    expect(r.calls).toHaveLength(0);

    const decision = await r.sign(p, { kind: "tmux-card", taskId: TASK, promptId: id }, `POST /tmux-prompts/${id}/answer`);
    const ok = await r.call(p, { path: answer(id), body: { key: "1" }, decision });
    expect(ok.status).toBe(200);
    expect(r.calls).toEqual([{ route: "POST /tmux-prompts/:id/answer", params: { id }, body: { key: "1" } }]);
    // The signed content is the card the phone was shown: the title, the folder and the two rows.
    const issued = await r.decisions.issueChallenge(p, { kind: "tmux-card", taskId: TASK, promptId: id });
    const shown = JSON.parse(new TextDecoder().decode(issued.contentBytes)) as { question: string; choices: Array<{ label: string }> };
    expect(shown.question).toBe(tmuxChoice.claudeTrustPromptText([FOLDER]));
    expect(shown.choices.map((c) => c.label)).toEqual(["Trust", "Don't trust"]);
  });

  test("a decision signed for the card is not reusable: the same challenge answers once", async () => {
    const id = registerTrustCard();
    const r = rig();
    const p = principal();
    const decision = await r.sign(p, { kind: "tmux-card", taskId: TASK, promptId: id }, `POST /tmux-prompts/${id}/answer`);
    expect((await r.call(p, { path: answer(id), body: { key: "1" }, decision })).status).toBe(200);
    const again = await r.call(p, { path: answer(id), body: { key: "1" }, decision });
    expect(again.status).toBe(403);
    expect(r.calls).toHaveLength(1);
  });

  test("\"Don't trust\" removes: it needs no signature, like any decline", async () => {
    const id = registerTrustCard();
    const r = rig();
    const res = await r.call(principal(), { path: answer(id), body: { key: "2" } });
    expect(res.status).toBe(200);
    expect(r.calls).toHaveLength(1);
    const bare = await r.call(principal(), { path: answer(id), body: { reject: true } });
    expect(bare.status).toBe(200);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a phone's decision is refused for anything but the registered trust card", () => {
  test("a card with the trust card's text and rows under another id: both rows are answered on the Mac", async () => {
    const fake = registerLookalike();
    const r = rig();
    const p = principal();
    const decision = await r.sign(p, { kind: "tmux-card", taskId: TASK, promptId: fake }, `POST /tmux-prompts/${fake}/answer`).catch(() => null);
    // Even a signature the phone could make over the lookalike's content passes nothing: the class rule refuses before the signature is read.
    for (const key of ["1", "2"]) {
      const res = await r.call(p, { path: answer(fake), body: { key }, ...(decision ? { decision } : {}) });
      expect(res.status, `key ${key}`).toBe(403);
      expect(json(res)).toMatchObject({ code: "not-remote-v1" });
    }
    expect(r.calls).toHaveLength(0);
  });

  test("an ordinary permission card does not take the labels: \"Trust\" is not one of its rows, and the id of a missing card is gone", async () => {
    const { id } = interactions.registerTmuxPrompt({
      taskId: TASK, runId: "run-perm", paneText: "Allow this command?", choices: [{ key: "1", label: "Trust" }, { key: "2", label: "Don't trust" }, { key: "3", label: "Yes" }], fingerprint: "perm",
    });
    open.push(id);
    const r = rig();
    const p = principal();
    for (const key of ["1", "2"]) {
      const res = await r.call(p, { path: answer(id), body: { key } });
      expect(res.status, `key ${key}`).toBe(403);
      expect(json(res)).toMatchObject({ code: "not-remote-v1" });
    }
    expect((await r.call(p, { path: answer(claudeCards.trustCardId("run-not-registered")), body: { key: "1" } })).status).toBe(404);
    expect(r.calls).toHaveLength(0);
  });

  test("free text and rows the card does not hold are refused on the trust card itself", async () => {
    const id = registerTrustCard();
    const r = rig();
    const p = principal();
    for (const body of [{ key: "Trust" }, { key: "3" }, { code: "Trust" }, { enter: true }, { key: "1", reject: true }, { text: "Trust" }, {}]) {
      const res = await r.call(p, { path: answer(id), body });
      expect([400, 403], JSON.stringify(body)).toContain(res.status);
    }
    expect(r.calls).toHaveLength(0);
  });
});
