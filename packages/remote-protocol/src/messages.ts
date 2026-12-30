/**
 * Every message a phone and the core exchange inside a Noise session, as ONE declarative spec per message. The spec drives:
 *   - the strict parser (`parseMessage`): the exact key set, exact types and lengths; an unknown field, a missing field or a
 *     wrong type is refused (invariant 13, "parse strictly, fail closed");
 *   - the JSON Schema (`schemaFor`, written to `schemas/messages/` by `scripts/gen-schemas.ts`), with `additionalProperties:false`;
 *   - the vectors (`vectors/agetor-messages.json`), which validate against both.
 * The Swift and Kotlin apps generate their models from the schemas and pass the same vectors.
 *
 * Envelope types are the message names below. Directions: `phone` messages the core receives (parsed with the strictest limits),
 * `core` messages a phone receives.
 */
import { concat, fromUtf8, isHex, utf8 } from "./bytes.ts";
import { canonicalBytes, parseJsonStrict, type Json } from "./canonical-json.ts";
import { DEVICE_NAME_MAX } from "./constants.ts";
import { REMOTE_LEVELS } from "./levels.ts";

export class ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ParseError";
  }
}

// ── The spec language ──────────────────────────────────────────────────────────────────────────────────────────────────

export type Spec =
  | { t: "str"; min?: number; max: number; pattern?: RegExp; patternHint?: string }
  | { t: "lit"; value: string | number | boolean }
  | { t: "int"; min: number; max: number }
  | { t: "bool" }
  | { t: "hex"; bytes: number }
  | { t: "b64"; maxBytes: number }
  | { t: "enum"; values: readonly string[] }
  | { t: "nullable"; of: Spec }
  | { t: "array"; of: Spec; max: number }
  | { t: "object"; fields: { [k: string]: Spec }; optional?: readonly string[] }
  | { t: "union"; tag: string; variants: { [k: string]: Spec & { t: "object" } } }
  | { t: "json"; maxChars: number };

const ID_RE = /^[A-Za-z0-9._:~-]+$/;
const id = (max = 128): Spec => ({ t: "str", min: 1, max, pattern: ID_RE, patternHint: "letters, digits and ._:~-" });
const hex = (bytes: number): Spec => ({ t: "hex", bytes });
const int = (min: number, max: number): Spec => ({ t: "int", min, max });
const str = (max: number, min = 0): Spec => ({ t: "str", min, max });
const nullable = (of: Spec): Spec => ({ t: "nullable", of });
const obj = (fields: { [k: string]: Spec }, optional: readonly string[] = []): Spec & { t: "object" } => ({ t: "object", fields, optional });
const levelEnum: Spec = { t: "enum", values: REMOTE_LEVELS };

const MS = int(0, 253402300799999);
const CHALLENGE = hex(16);
const SESSION_HASH = hex(32);
const SIG = hex(64);
const P256_PUB = hex(65);
const X25519_PUB = hex(32);
const DEVICE_ID = hex(16);
const CONTENT_HASH: Spec = { t: "str", min: 71, max: 71, pattern: /^sha256:[0-9a-f]{64}$/, patternHint: "sha256: and 64 lowercase hex digits" };

/** What a phone names when it asks for a challenge. The core builds the exact bytes to show from its own state. */
const TARGET: Spec = {
  t: "union",
  tag: "kind",
  variants: {
    plan: obj({ kind: { t: "lit", value: "plan" }, taskId: id(), planId: id() }),
    "plan-edit": obj({ kind: { t: "lit", value: "plan-edit" }, taskId: id(), planId: id(), body: str(262144) }),
    "claude-plan": obj({ kind: { t: "lit", value: "claude-plan" }, taskId: id(), promptId: id(), row: { t: "enum", values: ["auto", "manual"] } }),
    "tmux-card": obj({ kind: { t: "lit", value: "tmux-card" }, taskId: id(), promptId: id() }),
    "fx-permission": obj({ kind: { t: "lit", value: "fx-permission" }, taskId: id(), permissionId: id() }),
    gate: obj({ kind: { t: "lit", value: "gate" }, taskId: id(), stepId: id(), seq: int(0, 2 ** 31) }),
    "fx-resume": obj({ kind: { t: "lit", value: "fx-resume" }, taskId: id() }),
    "crew-action": obj({ kind: { t: "lit", value: "crew-action" }, taskId: id(), crewId: id(), actionId: id() }),
    "crew-outside": obj({ kind: { t: "lit", value: "crew-outside" }, taskId: id(), crewId: id(), outsideId: id() }),
    "task-start": obj({ kind: { t: "lit", value: "task-start" }, taskId: id() }),
  },
};

export const DECISIONS = ["approve", "allow-once", "accept", "return", "resume", "edit"] as const;

/**
 * The signed decision (spec "Signed decisions"): the exact payload the approve key signed, plus the signature.
 * `nextStepIds` is there only where the user accepts a pipeline's review and picked which steps come next.
 */
export const DECISION_PAYLOAD: Spec = obj(
  {
    v: { t: "lit", value: 1 },
    kind: { t: "lit", value: "decision" },
    deviceId: DEVICE_ID,
    sessionHash: SESSION_HASH,
    challenge: CHALLENGE,
    route: str(400, 3),
    target: TARGET,
    contentHash: CONTENT_HASH,
    decision: { t: "enum", values: DECISIONS },
    comment: nullable(str(4000)),
    nextStepIds: { t: "array", of: id(), max: 100 },
    ts: MS,
  },
  ["nextStepIds"],
);
const SIGNED_DECISION: Spec = obj({ payload: DECISION_PAYLOAD, sig: SIG });

export const UNLOCK_PAYLOAD: Spec = obj({ kind: { t: "lit", value: "unlock" }, sessionHash: SESSION_HASH, expiresAt: MS });

const REMOTE_POLICY_ENTRY: Spec = obj({
  method: { t: "enum", values: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
  route: str(200, 1),
  level: levelEnum,
  stepUp: { t: "enum", values: ["none", "unlock", "signed"] },
  rate: { t: "enum", values: ["normal", "heavy", "stop"] },
});

// `id` and `subagentId` are absent on a live-only frame (a subagent chunk the core has not persisted yet).
const RUN_EVENT: Spec = obj(
  {
    id: int(0, 2 ** 53 - 1),
    runId: id(),
    taskId: id(),
    stream: str(32, 1),
    data: { t: "str", max: 67108864 },
    ts: MS,
    subagentId: nullable(id()),
  },
  ["id", "subagentId"],
);

const REPLAY_META: Spec = obj(
  { earliestId: nullable(int(0, 2 ** 53 - 1)), hasMore: { t: "bool" }, resumedAfter: int(0, 2 ** 53 - 1), snapshotRequired: { t: "lit", value: true } },
  ["resumedAfter", "snapshotRequired"],
);

// ── The live view (docs/architecture/live-view.md) ─────────────────────────────────────────────────────────────────────

const LIVE = id(64);
const TAB = id(64);
/** A place in the page's own pixels, or in the points of a device. */
const PLACE = int(0, 20_000);
export const LIVE_KEYS = ["Enter", "Backspace", "Delete", "Tab", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"] as const;
export const LIVE_BUTTONS = ["home", "back", "recents", "turn"] as const;
const lit = (value: string): Spec => ({ t: "lit", value });

/** What the user does in the tab that is shown, or with the tabs. Each says its tab: another one may have come to the screen meanwhile. */
const LIVE_ACT: Spec = {
  t: "union",
  tag: "kind",
  variants: {
    tap: obj({ kind: lit("tap"), tab: TAB, x: PLACE, y: PLACE }),
    touch: obj({ kind: lit("touch"), tab: TAB, phase: { t: "enum", values: ["down", "move", "up"] }, x: PLACE, y: PLACE }),
    scroll: obj({ kind: lit("scroll"), tab: TAB, x: PLACE, y: PLACE, dx: int(-20_000, 20_000), dy: int(-20_000, 20_000) }),
    text: obj({ kind: lit("text"), tab: TAB, text: str(10_000, 1) }),
    key: obj({ kind: lit("key"), tab: TAB, key: { t: "enum", values: LIVE_KEYS } }),
    press: obj({ kind: lit("press"), tab: TAB, button: { t: "enum", values: LIVE_BUTTONS } }),
    go: obj({ kind: lit("go"), tab: TAB, address: str(4000, 1) }),
    move: obj({ kind: lit("move"), tab: TAB, to: { t: "enum", values: ["back", "forward", "reload", "stop"] } }),
    open: obj({ kind: lit("open"), address: str(4000) }),
    close: obj({ kind: lit("close"), tab: TAB }),
    answer: obj({ kind: lit("answer"), ask: id(64), accept: { t: "bool" }, choice: nullable(int(0, 100_000)), text: nullable(str(10_000)) }),
    devices: obj({ kind: lit("devices") }),
    device: obj({ kind: lit("device"), device: str(200, 1), fresh: { t: "bool" } }),
  },
};

const LIVE_TAB: Spec = obj({
  id: TAB,
  title: str(300),
  address: str(4000),
  /** The name of the accounts it has. Null for a device. */
  accounts: nullable(str(40)),
  /** An agent opened it. */
  agents: { t: "bool" },
  loading: { t: "bool" },
  canGoBack: { t: "bool" },
  canGoForward: { t: "bool" },
  /** Why it shows nothing. */
  problem: nullable(str(1000)),
  /** Only to look at: a test runs in it. */
  watchOnly: { t: "bool" },
  device: nullable(obj({ platform: { t: "enum", values: ["ios", "android"] }, os: str(100), buttons: { t: "array", of: { t: "enum", values: LIVE_BUTTONS }, max: 8 } })),
});

/** What the shown page waits for. */
const LIVE_ASK: Spec = {
  t: "union",
  tag: "kind",
  variants: {
    choose: obj({ kind: lit("choose"), id: id(64), options: { t: "array", of: obj({ label: str(300), group: nullable(str(300)), selected: { t: "bool" }, disabled: { t: "bool" } }), max: 500 } }),
    dialog: obj({ kind: lit("dialog"), id: id(64), type: { t: "enum", values: ["alert", "confirm", "prompt", "beforeunload"] }, message: str(5000), value: str(5000) }),
    files: obj({ kind: lit("files"), id: id(64) }),
  },
};

const LIVE_DEVICES: Spec = {
  t: "array",
  max: 4,
  of: obj({
    platform: { t: "enum", values: ["ios", "android"] },
    missing: nullable(str(1000)),
    devices: { t: "array", of: obj({ id: str(200, 1), name: str(300), os: str(100), running: { t: "bool" } }), max: 200 },
  }),
};

// ── A terminal (docs/architecture/phone-terminal.md) ───────────────────────────────────────────────────────────────────

const VIEW = id(64);
export const TERMINAL_KEYS = [
  "Enter", "Backspace", "Delete", "Tab", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown",
] as const;
export const TERMINAL_COLS = { min: 10, max: 500 } as const;
export const TERMINAL_ROWS = { min: 3, max: 200 } as const;
const COLS = int(TERMINAL_COLS.min, TERMINAL_COLS.max);
const ROWS = int(TERMINAL_ROWS.min, TERMINAL_ROWS.max);
const LINE_NUMBER = int(0, 2 ** 53 - 1);
/** 0 to 255 of the palette, or 2^24 and an RGB color. */
const COLOR = int(0, 2 ** 25 - 1);

const TERMINAL_OWNER: Spec = {
  t: "union",
  tag: "kind",
  variants: { task: obj({ kind: lit("task"), id: id() }), crew: obj({ kind: lit("crew"), id: id() }) },
};

const TERMINAL_ACT: Spec = {
  t: "union",
  tag: "kind",
  variants: {
    text: obj({ kind: lit("text"), tab: TAB, text: str(10_000, 1) }),
    paste: obj({ kind: lit("paste"), tab: TAB, text: str(100_000, 1) }),
    key: obj({ kind: lit("key"), tab: TAB, key: { t: "enum", values: TERMINAL_KEYS }, ctrl: { t: "bool" }, alt: { t: "bool" }, shift: { t: "bool" } }),
    scroll: obj({ kind: lit("scroll"), tab: TAB, lines: int(-200, 200), x: int(0, TERMINAL_COLS.max), y: int(0, TERMINAL_ROWS.max) }),
    new: obj({ kind: lit("new"), place: nullable(str(4000, 1)) }),
    close: obj({ kind: lit("close"), tab: TAB }),
  },
};

const TERMINAL_LINE: Spec = obj({
  at: LINE_NUMBER,
  wrapped: { t: "bool" },
  runs: {
    t: "array",
    max: TERMINAL_COLS.max,
    // A cell holds a letter with all that is written over it.
    of: obj({ text: str(20_000, 1), cells: int(1, TERMINAL_COLS.max), fg: COLOR, bg: COLOR, marks: int(1, 127) }, ["fg", "bg", "marks"]),
  },
});

/** `both`: a control message either side may send (the in-band rekey marker). */
export type Direction = "phone" | "core" | "both";

export interface MessageSpec {
  dir: Direction;
  spec: Spec;
  /** How many raw bytes may follow the JSON, which a line feed ends: canonical JSON has none. The field `bytes` holds them. */
  bytes?: number;
}

export const MESSAGES = {
  // ── phone → core ───────────────────────────────────────────────────────────────────────────────────────────────────
  binding: { dir: "phone", spec: obj({ deviceId: DEVICE_ID, sig: SIG }) },
  "pairing-request": {
    dir: "phone",
    spec: obj({
      name: str(400, 1),
      platform: { t: "enum", values: ["ios", "android"] },
      appVersion: str(64, 1),
      sessionPub: P256_PUB,
      approvePub: P256_PUB,
      pushPub: X25519_PUB,
      sessionSig: SIG,
      approveSig: SIG,
    }),
  },
  request: {
    dir: "phone",
    spec: obj({
      id: id(64),
      method: { t: "enum", values: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
      path: { t: "str", min: 1, max: 2000, pattern: /^\/[^\s?#]*$/, patternHint: "an absolute path with no query or fragment" },
      query: nullable({ t: "str", max: 4000, pattern: /^[^\s#]*$/ }),
      body: nullable({ t: "json", maxChars: 1048576 }),
      idem: nullable(hex(16)),
      decision: nullable(SIGNED_DECISION),
    }),
  },
  "subscribe-task": { dir: "phone", spec: obj({ sub: id(64), taskId: id(), afterId: nullable(int(0, 2 ** 53 - 1)), maxBytes: nullable(int(1, 67108864)) }) },
  "subscribe-global": { dir: "phone", spec: obj({ sub: id(64) }) },
  unsubscribe: { dir: "phone", spec: obj({ sub: id(64) }) },
  /** Sent under the old key; after it, the sender rekeys its send cipher and the receiver its receive cipher. */
  rekey: { dir: "both", spec: obj({}) },
  challenge: { dir: "phone", spec: obj({ id: id(64), target: TARGET }) },
  unlock: { dir: "phone", spec: obj({ id: id(64), payload: UNLOCK_PAYLOAD, sig: SIG }) },
  "push-register": { dir: "phone", spec: obj({ id: id(64), pushRef: str(512, 1), sendKey: hex(32) }) },
  "revoke-self": { dir: "phone", spec: obj({ id: id(64) }) },
  "live-open": { dir: "phone", spec: obj({ id: id(64), live: LIVE, taskId: id() }) },
  "live-show": { dir: "phone", spec: obj({ live: LIVE, n: int(1, 2 ** 53 - 1), tab: nullable(TAB), width: int(100, 4000), height: int(100, 4000), scale: int(1, 4), wide: { t: "bool" } }) },
  "live-drawn": { dir: "phone", spec: obj({ live: LIVE, n: int(1, 2 ** 53 - 1) }) },
  "live-act": { dir: "phone", spec: obj({ live: LIVE, act: LIVE_ACT }) },
  "live-close": { dir: "phone", spec: obj({ live: LIVE }) },
  "terminal-open": { dir: "phone", spec: obj({ id: id(64), view: VIEW, owner: TERMINAL_OWNER }) },
  "terminal-show": { dir: "phone", spec: obj({ view: VIEW, tab: nullable(TAB), cols: COLS, rows: ROWS }) },
  "terminal-drawn": { dir: "phone", spec: obj({ view: VIEW, n: int(1, 2 ** 53 - 1) }) },
  "terminal-act": { dir: "phone", spec: obj({ view: VIEW, act: TERMINAL_ACT }) },
  "terminal-close": { dir: "phone", spec: obj({ view: VIEW }) },

  // ── core → phone ───────────────────────────────────────────────────────────────────────────────────────────────────
  "pairing-result": { dir: "core", spec: obj({ deviceId: DEVICE_ID, linkSecret: hex(32), level: levelEnum }) },
  hello: {
    dir: "core",
    spec: obj({
      protocolVersion: int(1, 1000),
      minProtocolVersion: int(1, 1000),
      deviceId: DEVICE_ID,
      level: levelEnum,
      routes: { t: "array", of: REMOTE_POLICY_ENTRY, max: 200 },
      auditHead: nullable(obj({ seq: int(0, 2 ** 53 - 1), hash: hex(32) })),
      clock: MS,
      macName: str(DEVICE_NAME_MAX, 1),
    }),
  },
  response: {
    dir: "core",
    spec: obj({
      id: id(64),
      status: int(100, 599),
      contentType: str(128),
      encoding: { t: "enum", values: ["utf8", "base64"] },
      body: { t: "str", max: 89478485 },
    }),
  },
  "task-meta": { dir: "core", spec: obj({ sub: id(64), taskId: id(), meta: REPLAY_META }) },
  "task-event": {
    dir: "core",
    spec: obj(
      { sub: id(64), event: RUN_EVENT, parsed: { t: "json", maxChars: 1048576 }, truncated: obj({ eventId: int(0, 2 ** 53 - 1), fullBytes: int(0, 2 ** 53 - 1) }) },
      ["parsed", "truncated"],
    ),
  },
  "global-event": { dir: "core", spec: obj({ sub: id(64), event: { t: "json", maxChars: 1048576 } }) },
  "snapshot-required": { dir: "core", spec: obj({ sub: id(64), reason: { t: "enum", values: ["backpressure", "gap", "restart"] } }) },
  "challenge-issued": {
    dir: "core",
    spec: obj({ id: id(64), challenge: CHALLENGE, contentBytes: { t: "b64", maxBytes: 1048576 }, contentHash: CONTENT_HASH, expiresAt: MS }),
  },
  "unlock-ok": { dir: "core", spec: obj({ id: id(64), expiresAt: MS }) },
  ok: { dir: "core", spec: obj({ id: id(64) }) },
  /** `shows`: the `n` of the newest `live-show` that this knows of. What is shown in an older state isn't what the phone asked for. */
  "live-state": { dir: "core", spec: obj({ live: LIVE, shows: int(0, 2 ** 53 - 1), tabs: { t: "array", of: LIVE_TAB, max: 50 }, shown: nullable(TAB), ask: nullable(LIVE_ASK), typing: { t: "bool" } }) },
  "live-devices": { dir: "core", spec: obj({ live: LIVE, systems: LIVE_DEVICES }) },
  "live-note": { dir: "core", spec: obj({ live: LIVE, text: str(1000, 1) }) },
  /**
   * `width` and `height`: of the page, in its own pixels. `across` and `down`: of the whole picture. The bytes are a WebP of the part
   * at `x`, `y` that is `partWidth` by `partHeight` of the picture; when that is all of it, whatever was there before is gone.
   */
  "live-picture": {
    dir: "core",
    bytes: 4 * 1024 * 1024,
    spec: obj({
      live: LIVE, tab: TAB, n: int(1, 2 ** 53 - 1), width: int(1, 20_000), height: int(1, 20_000), across: int(1, 8192), down: int(1, 8192),
      x: int(0, 8192), y: int(0, 8192), partWidth: int(1, 8192), partHeight: int(1, 8192),
    }),
  },
  "live-over": { dir: "core", spec: obj({ live: LIVE, reason: { t: "enum", values: ["gone", "replaced", "failed"] } }) },
  "terminal-state": {
    dir: "core",
    spec: obj({
      view: VIEW,
      tabs: { t: "array", of: obj({ id: TAB, title: str(300), folder: str(4000) }), max: 50 },
      shown: nullable(TAB),
      places: { t: "array", of: obj({ id: str(4000, 1), name: str(300) }), max: 200 },
    }),
  },
  "terminal-screen": {
    dir: "core",
    spec: obj({
      view: VIEW, tab: TAB, n: int(1, 2 ** 53 - 1), cols: COLS, rows: ROWS, fresh: { t: "bool" }, first: LINE_NUMBER, top: LINE_NUMBER,
      cursor: nullable(obj({ x: int(0, TERMINAL_COLS.max), at: LINE_NUMBER })), scrolls: { t: "bool" }, lines: { t: "array", of: TERMINAL_LINE, max: 1000 },
    }),
  },
  "terminal-note": { dir: "core", spec: obj({ view: VIEW, text: str(1000, 1) }) },
  "terminal-over": { dir: "core", spec: obj({ view: VIEW, reason: { t: "enum", values: ["gone", "replaced", "taken", "failed"] } }) },
  error: { dir: "core", spec: obj({ id: nullable(id(64)), code: { t: "str", min: 1, max: 64, pattern: /^[a-z0-9-]+$/ }, message: str(400) }) },
} as const satisfies Record<string, MessageSpec>;

export type MessageType = keyof typeof MESSAGES;

export function isMessageType(t: string): t is MessageType {
  return Object.prototype.hasOwnProperty.call(MESSAGES, t);
}

// ── The strict parser ──────────────────────────────────────────────────────────────────────────────────────────────────

const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function isPlain(v: unknown): v is { [k: string]: unknown } {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function check(spec: Spec, v: unknown, path: string): unknown {
  const fail = (m: string): never => {
    throw new ParseError(`${path || "message"}: ${m}`);
  };
  switch (spec.t) {
    case "str": {
      if (typeof v !== "string") return fail("expected a string");
      if (v.length > spec.max) return fail("too long");
      if ((spec.min ?? 0) > v.length) return fail("too short");
      if (spec.pattern && !spec.pattern.test(v)) return fail("bad format");
      return v;
    }
    case "lit":
      return v === spec.value ? v : fail(`must be ${JSON.stringify(spec.value)}`);
    case "int":
      if (typeof v !== "number" || !Number.isSafeInteger(v)) return fail("expected an integer");
      if (v < spec.min || v > spec.max) return fail("out of range");
      return v;
    case "bool":
      return typeof v === "boolean" ? v : fail("expected a boolean");
    case "hex":
      return isHex(v, spec.bytes) ? v : fail(`expected ${spec.bytes} bytes of lowercase hex`);
    case "b64":
      if (typeof v !== "string" || !B64_RE.test(v)) return fail("expected base64");
      if ((v.length / 4) * 3 > spec.maxBytes + 2) return fail("too long");
      return v;
    case "enum":
      return typeof v === "string" && spec.values.includes(v) ? v : fail(`expected one of ${spec.values.join(", ")}`);
    case "nullable":
      return v === null ? null : check(spec.of, v, path);
    case "array": {
      if (!Array.isArray(v)) return fail("expected an array");
      if (v.length > spec.max) return fail("too many items");
      return v.map((x, i) => check(spec.of, x, `${path}[${i}]`));
    }
    case "object": {
      if (!isPlain(v)) return fail("expected an object");
      const out: { [k: string]: unknown } = {};
      const optional = new Set(spec.optional ?? []);
      for (const k of Object.keys(v)) if (!Object.prototype.hasOwnProperty.call(spec.fields, k)) return fail(`unknown field ${JSON.stringify(k)}`);
      for (const [k, s] of Object.entries(spec.fields)) {
        if (!Object.prototype.hasOwnProperty.call(v, k)) {
          if (optional.has(k)) continue;
          return fail(`missing field ${JSON.stringify(k)}`);
        }
        out[k] = check(s, v[k], path ? `${path}.${k}` : k);
      }
      return out;
    }
    case "union": {
      if (!isPlain(v)) return fail("expected an object");
      const tag = v[spec.tag];
      if (typeof tag !== "string" || !Object.prototype.hasOwnProperty.call(spec.variants, tag)) return fail(`unknown ${spec.tag}`);
      return check(spec.variants[tag]!, v, path);
    }
    case "json": {
      // Already parsed by the strict JSON parser (no duplicate keys, finite numbers); here only bound its size.
      let size = 0;
      try {
        size = JSON.stringify(v).length;
      } catch {
        return fail("not JSON");
      }
      return size <= spec.maxChars ? v : fail("too large");
    }
  }
}

/** Parse and validate an already-decoded value against a spec. */
export function parseValue<T>(spec: Spec, value: unknown): T {
  return check(spec, value, "") as T;
}

const LINE_FEED = 0x0a;
/** The most bytes a type may carry beside its JSON; 0 for one that is JSON alone. */
export const bytesOf = (type: MessageType): number => (MESSAGES[type] as MessageSpec).bytes ?? 0;

/** Parse a message body (the canonical JSON bytes of an envelope chunk set) for a message type, strictly. */
export function parseMessage<T = unknown>(type: string, body: Uint8Array | string): T {
  if (!isMessageType(type)) throw new ParseError(`unknown message type ${JSON.stringify(type.slice(0, 64))}`);
  if (bytesOf(type) > 0) {
    const all = typeof body === "string" ? utf8(body) : body;
    const end = all.indexOf(LINE_FEED);
    if (end < 0) throw new ParseError("no bytes");
    const bytes = all.subarray(end + 1);
    if (bytes.length === 0 || bytes.length > bytesOf(type)) throw new ParseError("bytes: bad length");
    return { ...(parseJson<object>(type, all.subarray(0, end))), bytes } as T;
  }
  return parseJson<T>(type, body);
}

function parseJson<T>(type: MessageType, body: Uint8Array | string): T {
  let value: Json;
  try {
    value = parseJsonStrict(typeof body === "string" ? body : fromUtf8(body));
  } catch {
    throw new ParseError("not valid JSON");
  }
  return parseValue<T>(MESSAGES[type].spec, value);
}

/** Validate then serialize a message the core sends, so a malformed message can never leave the core. */
export function encodeMessage(type: MessageType, value: unknown): Uint8Array {
  if (bytesOf(type) > 0) {
    const { bytes, ...head } = value as { bytes?: unknown };
    if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > bytesOf(type)) throw new ParseError("bytes: bad length");
    parseValue(MESSAGES[type].spec, head);
    return concat(canonicalBytes(head), new Uint8Array([LINE_FEED]), bytes);
  }
  parseValue(MESSAGES[type].spec, value);
  return canonicalBytes(value);
}

// ── JSON Schema ────────────────────────────────────────────────────────────────────────────────────────────────────────

type Schema = { [k: string]: unknown };

export function schemaOf(spec: Spec): Schema {
  switch (spec.t) {
    case "str": {
      const s: Schema = { type: "string", maxLength: spec.max };
      if (spec.min) s.minLength = spec.min;
      if (spec.pattern) s.pattern = spec.pattern.source;
      return s;
    }
    case "lit":
      return { const: spec.value };
    case "int":
      return { type: "integer", minimum: spec.min, maximum: spec.max };
    case "bool":
      return { type: "boolean" };
    case "hex":
      return { type: "string", pattern: `^[0-9a-f]{${spec.bytes * 2}}$` };
    case "b64":
      return { type: "string", contentEncoding: "base64", pattern: "^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$", maxLength: Math.ceil((spec.maxBytes / 3) * 4) + 4 };
    case "enum":
      return { type: "string", enum: [...spec.values] };
    case "nullable":
      return { anyOf: [schemaOf(spec.of), { type: "null" }] };
    case "array":
      return { type: "array", items: schemaOf(spec.of), maxItems: spec.max };
    case "object": {
      const optional = new Set(spec.optional ?? []);
      return {
        type: "object",
        properties: Object.fromEntries(Object.entries(spec.fields).map(([k, s]) => [k, schemaOf(s)])),
        required: Object.keys(spec.fields).filter((k) => !optional.has(k)),
        additionalProperties: false,
      };
    }
    case "union":
      return { oneOf: Object.values(spec.variants).map(schemaOf) };
    case "json":
      return { description: `any JSON value, at most ${spec.maxChars} characters when serialized` };
  }
}

export function schemaFor(type: MessageType): Schema {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: `https://agetor.dev/schemas/remote/messages/${type}.json`,
    title: type,
    "x-direction": MESSAGES[type].dir,
    ...(bytesOf(type) > 0 ? { "x-bytes": bytesOf(type) } : {}),
    ...schemaOf(MESSAGES[type].spec),
  };
}

// ── Device names ───────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Clean a name the phone supplied before it is shown or stored: strip control, bidirectional-override, zero-width and
 * other invisible characters, collapse whitespace, and cap at 40 UTF-16 units, as the message specs count. The key helper window,
 * Settings, the CLI and the audit log only ever see the cleaned form.
 */
export function cleanDeviceName(raw: string): string {
  let out = "";
  for (const ch of raw) {
    const c = ch.codePointAt(0)!;
    const control = c < 0x20 || (c >= 0x7f && c <= 0x9f);
    const invisible =
      (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2060 && c <= 0x2064) ||
      (c >= 0x2066 && c <= 0x2069) || c === 0xfeff || c === 0x00ad || c === 0x061c || c === 0x180e ||
      (c >= 0xe0000 && c <= 0xe007f) || (c >= 0xfff0 && c <= 0xfffb) || (c >= 0xfe00 && c <= 0xfe0f);
    if (!control && !invisible) out += ch;
  }
  out = out.replace(/\s+/g, " ").trim();
  // Counted as the message specs count, and never cut inside a character.
  while (out.length > DEVICE_NAME_MAX) out = Array.from(out).slice(0, -1).join("");
  return out.trim();
}
