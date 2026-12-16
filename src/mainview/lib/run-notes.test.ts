import { describe, expect, test } from "bun:test";
import {
  isReconnectingMessage,
  isReconnectingStatus,
  legacyRunNote,
  runIsReconnecting,
  runSignInStatus,
} from "./run-notes.ts";
import { CLAUDE_SIGN_IN_STATUS_PREFIX } from "../../shared/types.ts";

/** The sentence the core sends as `Run.legacyNote` (`LEGACY_STARTED_BEFORE_UPDATE_NOTE`, legacy-tmux/claude.ts, pinned there); the panel shows the run's own text. */
const LEGACY_RUN_NOTE = "Started before the update. If it looks stuck, press Stop; a message you send waits until it ends.";

const ev = (runId: string, stream: "status" | "assistant" | "stdout", data: string) => ({ runId, stream, data }) as const;
const run = (id: string, status: "running" | "failed", legacyNote?: string) => ({ id, status, ...(legacyNote ? { legacyNote } : {}) });

describe("legacyRunNote", () => {
  test("the newest running run with a note is shown, with the core's own text", () => {
    expect(legacyRunNote([run("r2", "running"), run("r1", "running", LEGACY_RUN_NOTE)])).toEqual({ runId: "r1", text: LEGACY_RUN_NOTE });
  });
  test("a settled run, or no note, shows nothing", () => {
    expect(legacyRunNote([run("r1", "failed", LEGACY_RUN_NOTE)])).toBeNull();
    expect(legacyRunNote([run("r1", "running")])).toBeNull();
    expect(legacyRunNote([])).toBeNull();
  });
});

describe("reconnecting", () => {
  test("the driver's status lines are recognised, an ordinary line is not", () => {
    expect(isReconnectingStatus("reconnecting to the agent host")).toBe(true);
    expect(isReconnectingStatus("the agent host is still starting — reconnecting")).toBe(true);
    expect(isReconnectingStatus("reconnected to the agent host after agetor restart")).toBe(false);
    expect(isReconnectingStatus("x".repeat(300) + " reconnecting")).toBe(false);
    expect(isReconnectingMessage("reconnecting to the agent host — try again in a moment")).toBe(true);
    expect(isReconnectingMessage("not found")).toBe(false);
  });

  test("a running run whose last word is the reconnecting line is reconnecting", () => {
    const events = [ev("r1", "assistant", "hi"), ev("r1", "status", "reconnecting to the agent host")];
    expect(runIsReconnecting(events, run("r1", "running"))).toBe(true);
  });

  test("any later event clears it, and another run's events do not", () => {
    const events = [ev("r1", "status", "reconnecting to the agent host"), ev("r1", "assistant", "back")];
    expect(runIsReconnecting(events, run("r1", "running"))).toBe(false);
    expect(runIsReconnecting([ev("r1", "status", "reconnecting to the agent host"), ev("r0", "assistant", "old")], run("r1", "running"))).toBe(true);
  });

  test("a settled run or no run is never reconnecting", () => {
    const events = [ev("r1", "status", "reconnecting to the agent host")];
    expect(runIsReconnecting(events, run("r1", "failed"))).toBe(false);
    expect(runIsReconnecting(events, null)).toBe(false);
  });
});

describe("runSignInStatus", () => {
  const signIn = (state: string, message: string) => `${CLAUDE_SIGN_IN_STATUS_PREFIX}${JSON.stringify({ state, message })}`;
  test("the newest sign-in line of the run is returned", () => {
    const events = [ev("r1", "status", signIn("error", "check failed")), ev("r1", "status", signIn("required", "Please run /login"))];
    expect(runSignInStatus(events, { id: "r1" })).toEqual({ state: "required", message: "Please run /login" });
  });
  test("another run's line, a malformed one, or no run gives none", () => {
    expect(runSignInStatus([ev("r0", "status", signIn("required", "x"))], { id: "r1" })).toBeNull();
    expect(runSignInStatus([ev("r1", "status", `${CLAUDE_SIGN_IN_STATUS_PREFIX}{nope`)], { id: "r1" })).toBeNull();
    expect(runSignInStatus([ev("r1", "stdout", signIn("required", "x"))], { id: "r1" })).toBeNull();
    expect(runSignInStatus([], null)).toBeNull();
  });
});
