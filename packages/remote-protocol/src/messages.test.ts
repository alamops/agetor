import { describe, expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv";
import { resolve } from "node:path";
import { toHex, utf8 } from "./bytes.ts";
import { bytesOf, DECISIONS, MESSAGES, ParseError, cleanDeviceName, encodeMessage, isMessageType, parseMessage, schemaFor, type MessageType } from "./messages.ts";
import vectors from "../vectors/agetor-messages.json";

const h = (bytes: number, fill = "ab") => fill.repeat(bytes);
const DEVICE = h(16);
const HASH = `sha256:${h(32, "cd")}`;
const TARGET_PLAN = { kind: "plan", taskId: "t1", planId: "p2" };
const DECISION_PAYLOAD = {
  v: 1, kind: "decision", deviceId: DEVICE, sessionHash: h(32, "01"), challenge: h(16, "02"),
  route: "POST /tasks/t1/plans/p2/approve", target: TARGET_PLAN, contentHash: HASH, decision: "approve", comment: null, ts: 1795560000000,
};
const RUN_EVENT = { id: 12, runId: "r1", taskId: "t1", stream: "assistant", data: "hello", ts: 1795560000000, subagentId: null };

/** One valid example per message type. The checked-in vectors are exactly these. */
export const EXAMPLES: Record<MessageType, unknown> = {
  binding: { deviceId: DEVICE, sig: h(64, "ef") },
  "pairing-request": { name: "Ana's iPhone", platform: "ios", appVersion: "1.0.0", sessionPub: `04${h(64)}`, approvePub: `04${h(64, "cd")}`, pushPub: h(32, "ef"), sessionSig: h(64, "11"), approveSig: h(64, "22") },
  request: { id: "r-1", method: "POST", path: "/runs/r1/input", query: null, body: { text: "continue" }, idem: h(16, "9a"), decision: null },
  "subscribe-task": { sub: "s1", taskId: "t1", afterId: 40, maxBytes: 262144 },
  "subscribe-global": { sub: "g1" },
  unsubscribe: { sub: "s1" },
  rekey: {},
  challenge: { id: "c-1", target: TARGET_PLAN },
  unlock: { id: "u-1", payload: { kind: "unlock", sessionHash: h(32, "01"), expiresAt: 1795560600000 }, sig: h(64, "33") },
  "push-register": { id: "p-1", pushRef: "opaque-ref", sendKey: h(32, "44") },
  "revoke-self": { id: "x-1" },
  "live-open": { id: "l-1", live: "v1", taskId: "t1" },
  "live-show": { live: "v1", n: 3, tab: "tab-1", width: 390, height: 700, scale: 3, wide: false },
  "live-drawn": { live: "v1", n: 7 },
  "live-act": { live: "v1", act: { kind: "tap", tab: "tab-1", x: 120, y: 48 } },
  "live-close": { live: "v1" },
  "terminal-open": { id: "t-1", view: "v1", owner: { kind: "task", id: "t1" } },
  "terminal-show": { view: "v1", tab: null, cols: 48, rows: 30 },
  "terminal-drawn": { view: "v1", n: 7 },
  "terminal-act": { view: "v1", act: { kind: "text", tab: "t1", text: "\u0003ls é" } },
  "terminal-close": { view: "v1" },
  "pairing-result": { deviceId: DEVICE, linkSecret: h(32, "66"), level: "respond" },
  hello: {
    protocolVersion: 1, minProtocolVersion: 1, deviceId: DEVICE, level: "respond",
    routes: [{ method: "GET", route: "/tasks", level: "observe", stepUp: "none", rate: "normal" }],
    auditHead: { seq: 7, hash: h(32, "77") }, clock: 1795560000000, macName: "Ana's MacBook",
  },
  response: { id: "r-1", status: 200, contentType: "application/json", encoding: "utf8", body: "{}" },
  "task-meta": { sub: "s1", taskId: "t1", meta: { earliestId: 3, hasMore: true } },
  "task-event": { sub: "s1", event: RUN_EVENT, parsed: { kind: "text" }, truncated: { eventId: 12, fullBytes: 20000 } },
  "global-event": { sub: "g1", event: { kind: "tasks-changed" } },
  "snapshot-required": { sub: "s1", reason: "backpressure" },
  "challenge-issued": { id: "c-1", challenge: h(16, "02"), contentBytes: "eyJhIjoxfQ==", contentHash: HASH, expiresAt: 1795560120000 },
  "unlock-ok": { id: "u-1", expiresAt: 1795560600000 },
  ok: { id: "x-1" },
  "live-state": {
    live: "v1", shows: 3,
    tabs: [
      { id: "tab-1", title: "Shop", address: "http://localhost:3000/", accounts: "Main", agents: true, loading: false, canGoBack: true, canGoForward: false, problem: null, watchOnly: false, device: null },
      { id: "tab-2", title: "iPhone 17", address: "", accounts: null, agents: false, loading: true, canGoBack: false, canGoForward: false, problem: null, watchOnly: false, device: { platform: "ios", os: "iOS 27.0", buttons: ["home", "turn"] } },
    ],
    shown: "tab-1", ask: { kind: "choose", id: "a1", options: [{ label: "Red", group: null, selected: true, disabled: false }] }, typing: true,
  },
  "live-devices": { live: "v1", systems: [{ platform: "ios", missing: null, devices: [{ id: "ios:1", name: "iPhone 17", os: "iOS 27.0", running: true }] }, { platform: "android", missing: "Android Studio isn't installed.", devices: [] }] },
  "live-note": { live: "v1", text: "There can be 20 tabs here. Close one first." },
  "live-picture": { live: "v1", tab: "tab-1", n: 7, width: 390, height: 700, across: 780, down: 1400, x: 10, y: 20, partWidth: 200, partHeight: 40 },
  "live-over": { live: "v1", reason: "gone" },
  "terminal-state": { view: "v1", tabs: [{ id: "s1", title: "Terminal 1", folder: "/Users/ana/shop" }], shown: "s1", places: [{ id: "web", name: "web" }] },
  "terminal-screen": {
    view: "v1", tab: "s1", n: 7, cols: 48, rows: 30, fresh: true, first: 0, top: 12, cursor: { x: 2, at: 13 }, scrolls: false,
    lines: [{ at: 12, wrapped: false, runs: [{ text: "ok ", cells: 3, fg: 2, marks: 1 }, { text: "漢字", cells: 4, bg: 33488896 }] }, { at: 13, wrapped: true, runs: [] }],
  },
  "terminal-note": { view: "v1", text: "There can be 8 terminals here. Close one first." },
  "terminal-over": { view: "v1", reason: "taken" },
  error: { id: null, code: "level", message: "this device's level is too low" },
};

/** As it goes into an envelope. A type with bytes gets some, and `parsed` is what comes out. */
const wire = (type: string, value: unknown) => JSON.stringify(value) + (bytesOf(type as MessageType) > 0 ? "\nabc" : "");
const parsed = (type: string, value: unknown) => (bytesOf(type as MessageType) > 0 ? { ...(value as object), bytes: utf8("abc") } : value);

/** A value that must be refused for a message type, with the reason. */
export const INVALID: Array<{ type: MessageType; why: string; value: unknown }> = [
  { type: "binding", why: "unknown field", value: { ...(EXAMPLES.binding as object), extra: 1 } },
  { type: "binding", why: "missing field", value: { deviceId: DEVICE } },
  { type: "binding", why: "uppercase hex", value: { deviceId: DEVICE.toUpperCase(), sig: h(64) } },
  { type: "binding", why: "short signature", value: { deviceId: DEVICE, sig: h(63) } },
  { type: "request", why: "a path with a query string", value: { ...(EXAMPLES.request as object), path: "/tasks?x=1" } },
  { type: "request", why: "a relative path", value: { ...(EXAMPLES.request as object), path: "tasks" } },
  { type: "request", why: "an unknown method", value: { ...(EXAMPLES.request as object), method: "TRACE" } },
  { type: "request", why: "an idem key of the wrong size", value: { ...(EXAMPLES.request as object), idem: h(8) } },
  { type: "request", why: "a decision with an unknown field", value: { ...(EXAMPLES.request as object), decision: { payload: DECISION_PAYLOAD, sig: h(64), extra: true } } },
  { type: "request", why: "a decision whose target is unknown", value: { ...(EXAMPLES.request as object), decision: { payload: { ...DECISION_PAYLOAD, target: { kind: "nope", taskId: "t" } }, sig: h(64) } } },
  { type: "pairing-request", why: "an unknown platform", value: { ...(EXAMPLES["pairing-request"] as object), platform: "windows" } },
  { type: "pairing-request", why: "a compressed P-256 key", value: { ...(EXAMPLES["pairing-request"] as object), sessionPub: h(33) } },
  { type: "subscribe-task", why: "a negative cursor", value: { ...(EXAMPLES["subscribe-task"] as object), afterId: -1 } },
  { type: "subscribe-task", why: "a task id with a slash", value: { ...(EXAMPLES["subscribe-task"] as object), taskId: "a/b" } },
  { type: "challenge", why: "a plan-edit target with no body", value: { id: "c", target: { kind: "plan-edit", taskId: "t", planId: "p" } } },
  { type: "unlock", why: "a payload of another kind", value: { id: "u", payload: { kind: "decision" }, sig: h(64) } },
  { type: "live-open", why: "no task", value: { id: "l-1", live: "v1", taskId: "" } },
  { type: "live-act", why: "an act the phone doesn't have", value: { live: "v1", act: { kind: "trust", tab: "tab-1" } } },
  { type: "live-act", why: "a key outside the list", value: { live: "v1", act: { kind: "key", tab: "tab-1", key: "F1" } } },
  { type: "live-act", why: "an act with a path", value: { live: "v1", act: { kind: "answer", ask: "a1", accept: true, choice: null, text: null, paths: ["/etc/passwd"] } } },
  { type: "live-act", why: "a tap that names no tab", value: { live: "v1", act: { kind: "tap", x: 1, y: 1 } } },
  { type: "live-act", why: "a place off the page", value: { live: "v1", act: { kind: "tap", tab: "tab-1", x: -1, y: 0 } } },
  { type: "live-show", why: "no size", value: { ...(EXAMPLES["live-show"] as object), width: 0 } },
  { type: "live-picture", why: "a part with nothing in it", value: { ...(EXAMPLES["live-picture"] as object), partWidth: 0 } },
  { type: "terminal-open", why: "terminals of something else", value: { id: "t-1", view: "v1", owner: { kind: "computer", id: "x" } } },
  { type: "terminal-show", why: "too narrow", value: { ...(EXAMPLES["terminal-show"] as object), cols: 1 } },
  { type: "terminal-act", why: "nothing to type", value: { view: "v1", act: { kind: "text", tab: "t1", text: "" } } },
  { type: "terminal-act", why: "text for no terminal in particular", value: { view: "v1", act: { kind: "text", text: "ls" } } },
  { type: "terminal-act", why: "a key outside the list", value: { view: "v1", act: { kind: "key", tab: "t1", key: "F1", ctrl: false, alt: false, shift: false } } },
  { type: "terminal-act", why: "a command to start with", value: { view: "v1", act: { kind: "new", place: null, command: "ls" } } },
  { type: "terminal-screen", why: "a line without its number", value: { ...(EXAMPLES["terminal-screen"] as object), lines: [{ wrapped: false, runs: [] }] } },
  { type: "terminal-screen", why: "a color that is none", value: { ...(EXAMPLES["terminal-screen"] as object), lines: [{ at: 1, wrapped: false, runs: [{ text: "x", cells: 1, fg: 33554432 }] }] } },
  { type: "hello", why: "a level outside the vocabulary", value: { ...(EXAMPLES.hello as object), level: "full" } },
  { type: "hello", why: "a Mac name over 40 characters", value: { ...(EXAMPLES.hello as object), macName: "m".repeat(41) } },
  { type: "response", why: "a status outside HTTP", value: { ...(EXAMPLES.response as object), status: 99 } },
  { type: "error", why: "a code with uppercase", value: { id: null, code: "Level", message: "x" } },
];

if (process.env.UPDATE_VECTORS === "1") {
  await Bun.write(
    resolve(import.meta.dir, "../vectors/agetor-messages.json"),
    JSON.stringify(
      {
        source: "Agetor session messages: one valid example per type, and values every strict parser must refuse",
        messages: Object.fromEntries(Object.entries(EXAMPLES).map(([t, v]) => [t, { direction: MESSAGES[t as MessageType].dir, value: v }])),
        invalid: INVALID.map((i) => ({ type: i.type, why: i.why, value: i.value })),
      },
      null,
      2,
    ) + "\n",
  );
}

const ajv = new Ajv2020({ strict: false, allErrors: false });
const validators = new Map<MessageType, ValidateFunction<unknown>>();
/** Compile each schema once (its $id may be registered only once per Ajv instance). */
function schemaAccepts(type: MessageType, value: unknown): boolean {
  let v = validators.get(type);
  if (!v) validators.set(type, (v = ajv.compile<unknown>(schemaFor(type))));
  return (v as unknown as (d: unknown) => boolean)(value);
}

describe("strict message parsers", () => {
  test("every message type has an example, and every example parses to itself", () => {
    expect(Object.keys(EXAMPLES).sort()).toEqual(Object.keys(MESSAGES).sort());
    for (const [type, value] of Object.entries(EXAMPLES)) {
      expect(parseMessage<unknown>(type, wire(type, value))).toEqual(parsed(type, value) as never);
    }
  });

  test("every invalid case is refused with a ParseError", () => {
    for (const bad of INVALID) {
      expect(() => parseMessage(bad.type, wire(bad.type, bad.value)), `${bad.type}: ${bad.why}`).toThrow(ParseError);
    }
  });

  test("the phone terminal is gone: its messages are not message types, its target and its decision are refused (P16)", () => {
    for (const t of ["terminal-attach", "terminal-input", "terminal-resize", "terminal-detach", "terminal-attached", "terminal-output", "terminal-closed"]) {
      expect(isMessageType(t), t).toBe(false);
      expect(Object.keys(MESSAGES)).not.toContain(t);
      expect(() => parseMessage(t, "{}"), t).toThrow(ParseError);
    }
    const terminalTarget = { kind: "terminal", taskId: "t1", tmuxSession: "agetor-0123456789ab" };
    expect(() => parseMessage("challenge", JSON.stringify({ id: "c-1", target: terminalTarget }))).toThrow(ParseError);
    expect(() => parseMessage("request", JSON.stringify({ ...(EXAMPLES.request as object), decision: { payload: { ...DECISION_PAYLOAD, target: terminalTarget }, sig: h(64) } }))).toThrow(ParseError);
    expect(() => parseMessage("request", JSON.stringify({ ...(EXAMPLES.request as object), decision: { payload: { ...DECISION_PAYLOAD, decision: "attach" }, sig: h(64) } }))).toThrow(ParseError);
    expect([...DECISIONS]).not.toContain("attach");
  });

  test("an unknown message type, bad JSON and a duplicate key are refused", () => {
    expect(() => parseMessage("nope", "{}")).toThrow(ParseError);
    expect(() => parseMessage("ok", "not json")).toThrow(ParseError);
    expect(() => parseMessage("ok", '{"id":"a","id":"b"}')).toThrow(ParseError);
    expect(() => parseMessage("ok", "[]")).toThrow(ParseError);
    expect(() => parseMessage("ok", "null")).toThrow(ParseError);
  });

  test("optional fields may be absent, and only those", () => {
    const { truncated, parsed, ...bare } = EXAMPLES["task-event"] as Record<string, unknown>;
    expect(truncated).toBeDefined();
    expect(parsed).toBeDefined();
    expect(() => parseMessage("task-event", JSON.stringify(bare))).not.toThrow();
    const { sub, ...noSub } = bare;
    expect(sub).toBe("s1");
    expect(() => parseMessage("task-event", JSON.stringify(noSub))).toThrow(ParseError);
  });

  test("fuzz: random JSON never throws anything but ParseError, for every message", () => {
    const rnd = (depth = 0): unknown => {
      const r = Math.random();
      if (depth > 3 || r < 0.35) return [null, true, false, 0, -1, 1.5, 2 ** 40, "", "a", "ab".repeat(40), "zz", "0".repeat(32)][Math.floor(Math.random() * 12)];
      if (r < 0.65) return Array.from({ length: Math.floor(Math.random() * 4) }, () => rnd(depth + 1));
      return Object.fromEntries(Array.from({ length: Math.floor(Math.random() * 5) }, () => [["id", "sub", "taskId", "kind", "sig", "data", "x"][Math.floor(Math.random() * 7)]!, rnd(depth + 1)]));
    };
    for (const type of Object.keys(MESSAGES)) {
      for (let i = 0; i < 300; i++) {
        const base = Math.random() < 0.5 ? structuredClone(EXAMPLES[type as MessageType]) : rnd();
        // mutate one field of a valid example half of the time
        if (base && typeof base === "object" && !Array.isArray(base) && Math.random() < 0.7) {
          const keys = Object.keys(base);
          if (keys.length) (base as Record<string, unknown>)[keys[Math.floor(Math.random() * keys.length)]!] = rnd();
        }
        try {
          parseMessage(type, wire(type, base));
        } catch (e) {
          expect(e).toBeInstanceOf(ParseError);
        }
      }
    }
  });

  test("encodeMessage refuses a malformed value and returns canonical bytes for a good one", () => {
    expect(() => encodeMessage("ok", { id: "x", extra: 1 })).toThrow(ParseError);
    expect(new TextDecoder().decode(encodeMessage("ok", { id: "x" }))).toBe('{"id":"x"}');
  });
});

describe("a message with bytes", () => {
  const head = EXAMPLES["live-picture"] as Record<string, unknown>;

  test("they come back as they were, line feeds and all", () => {
    const bytes = new Uint8Array([10, 0, 255, 10, 13, 10]);
    expect(parseMessage<Record<string, unknown>>("live-picture", encodeMessage("live-picture", { ...head, bytes }))).toEqual({ ...head, bytes });
  });

  test("none, too many, no line feed, or bytes behind another type are refused", () => {
    expect(() => encodeMessage("live-picture", head)).toThrow(ParseError);
    expect(() => encodeMessage("live-picture", { ...head, bytes: new Uint8Array(0) })).toThrow(ParseError);
    expect(() => encodeMessage("live-picture", { ...head, bytes: new Uint8Array(bytesOf("live-picture") + 1) })).toThrow(ParseError);
    expect(() => encodeMessage("ok", { id: "x", bytes: new Uint8Array(1) })).toThrow(ParseError);
    expect(() => parseMessage("live-picture", JSON.stringify(head))).toThrow(ParseError);
    expect(() => parseMessage("live-picture", `${JSON.stringify(head)}\n`)).toThrow(ParseError);
    expect(() => parseMessage("ok", '{"id":"x"}\nabc')).toThrow(ParseError);
  });
});

describe("JSON Schemas agree with the parsers", () => {
  test("every example validates against its schema and every invalid case does not", () => {
    for (const type of Object.keys(MESSAGES) as MessageType[]) {
      expect(schemaAccepts(type, EXAMPLES[type]), `${type} example`).toBe(true);
    }
    for (const bad of INVALID) {
      expect(schemaAccepts(bad.type, bad.value), `${bad.type}: ${bad.why}`).toBe(false);
    }
  });
});

describe("checked-in vectors", () => {
  test("the file is current (UPDATE_VECTORS=1 rewrites it after an intended change)", () => {
    const fresh = JSON.parse(JSON.stringify({
      messages: Object.fromEntries(Object.entries(EXAMPLES).map(([t, v]) => [t, { direction: MESSAGES[t as MessageType].dir, value: v }])),
      invalid: INVALID,
    }));
    expect(vectors.messages).toEqual(fresh.messages);
    expect(vectors.invalid).toEqual(fresh.invalid);
  });
  test("each vector parses (or is refused) under the parser and the schema", () => {
    for (const [type, entry] of Object.entries(vectors.messages)) {
      const value = (entry as { value: unknown }).value;
      expect(parseMessage<unknown>(type, wire(type, value))).toEqual(parsed(type, value) as never);
      expect(schemaAccepts(type as MessageType, value)).toBe(true);
    }
  });
});

describe("cleanDeviceName", () => {
  test("strips control, bidi, zero-width and tag characters", () => {
    expect(cleanDeviceName("Ana‮s iPhone\u0000")).toBe("Anas iPhone");
    expect(cleanDeviceName("A​n‏a﻿")).toBe("Ana");
    expect(cleanDeviceName("A\u{E0041}na")).toBe("Ana");
    expect(cleanDeviceName("  a \t\n b  ")).toBe("a b");
  });
  test("caps at 40 UTF-16 units, as the messages that carry it do, never splitting an emoji", () => {
    expect(cleanDeviceName("😀".repeat(60))).toBe("😀".repeat(20));
    expect(cleanDeviceName("x" + "😀".repeat(60))).toBe("x" + "😀".repeat(19));
    expect(cleanDeviceName("x".repeat(100)).length).toBe(40);
  });
  test("an all-invisible name cleans to empty", () => {
    expect(cleanDeviceName("​‮\u0007")).toBe("");
    expect(toHex(utf8("a")).length).toBe(2);
  });
});
