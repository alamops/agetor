import { describe, expect, test } from "bun:test";
import {
  HOST_COMMAND_TYPES,
  HOST_PROTOCOL,
  SUPPORTED_HOST_PROTOCOLS,
  encodeHostMessage,
  endpointToString,
  isClaudeExtOp,
  isHostCommandType,
  isHostId,
  parseEndpoint,
  parseMessage,
  recordFrame,
} from "./protocol.ts";

describe("protocol", () => {
  test("the protocol number is 1 and today's host supports only it", () => {
    expect(HOST_PROTOCOL).toBe(1);
    expect(SUPPORTED_HOST_PROTOCOLS).toEqual([1]);
  });

  test("an endpoint round-trips through its string form, and anything else is refused", () => {
    for (const e of [
      { kind: "unix", path: "/tmp/a b/x.sock" },
      { kind: "tcp", host: "127.0.0.1", port: 51234 },
    ] as const) expect(parseEndpoint(endpointToString(e))).toEqual(e);
    for (const bad of ["", "unix:", "tcp:127.0.0.1:0", "tcp:127.0.0.1:70000", "tcp:0.0.0.0:80", "tcp:localhost:80", "http://x", null, 5]) {
      expect(parseEndpoint(bad)).toBeNull();
    }
  });

  test("a host id is 12 lowercase hex characters", () => {
    expect(isHostId("0123456789ab")).toBe(true);
    for (const bad of ["0123456789AB", "0123456789a", "0123456789abc", "../etc/passwd", "", 12, null]) expect(isHostId(bad)).toBe(false);
  });

  test("command types are exactly the ten of the plans", () => {
    expect([...HOST_COMMAND_TYPES]).toEqual(["prompt", "answer", "interrupt", "stop-task", "set-mode", "set-model", "set-effort", "stdin-line", "stop", "request"]);
    for (const t of HOST_COMMAND_TYPES) expect(isHostCommandType(t)).toBe(true);
    expect(isHostCommandType("kill")).toBe(false);
  });

  test("a request's op is one this build knows; anything else is not", () => {
    for (const op of ["capabilities", "status", "login-wait"]) expect(isClaudeExtOp(op)).toBe(true);
    for (const bad of ["", "from-a-newer-core", "toString", null, 3, ["status"]]) expect(isClaudeExtOp(bad)).toBe(false);
  });

  test("a reply is one line that parses back, done or not", () => {
    for (const m of [
      { t: "reply", id: "r1", ok: true, data: [{ name: "two\nlines" }] },
      { t: "reply", id: "r1", ok: false, code: "busy", message: "a turn runs" },
    ] as const) {
      const frame = encodeHostMessage(m as Parameters<typeof encodeHostMessage>[0]);
      expect(frame.indexOf("\n")).toBe(frame.length - 1);
      expect(parseMessage(frame.trim())).toEqual(m as unknown as Record<string, unknown>);
    }
  });

  test("a record frame wraps the log line unchanged and parses back", () => {
    const line = JSON.stringify({ seq: 4, at: 9, k: "out", line: 'a "quoted" \n line' });
    const frame = recordFrame(line);
    expect(frame.endsWith("\n")).toBe(true);
    expect(JSON.parse(frame)).toEqual({ t: "record", rec: JSON.parse(line) });
  });

  test("parseMessage wants a JSON object with a string t", () => {
    expect(parseMessage('{"t":"hello"}')).toEqual({ t: "hello" });
    for (const bad of ["x", "[]", "null", '{"t":1}', "{}", ""]) expect(parseMessage(bad)).toBeNull();
  });
});
