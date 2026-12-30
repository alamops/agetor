// POSIX-only test suite (shell/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, afterEach, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

// A turn slot / sendTurn the test starts is the code under test: a rejection of
// it is a failure, not noise. Collected here, asserted empty after every test
// (an empty `.catch(() => {})` would hide it).
const backgroundErrors: unknown[] = [];
const noteBackgroundError = (e: unknown): void => { backgroundErrors.push(e); };
if (!AGETOR_WINDOWS_SKIP) afterEach(() => {
  expect(backgroundErrors.splice(0)).toEqual([]);
});

// Pre-set AGETOR_DATA_DIR before the tailer's transitive db.ts import —
// same convention as claude-tailer-queue.test.ts / claude-tailer-death.test.ts.
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-continuation-"));

const {
  __forTest,
  setContinuationRunFactory,
  setBackgroundTaskSettledHandler,
  setContinuationWatchdogMs,
  drainSessionJsonl,
  sessionHasTurn,
} = await import("./claude-tailer-test-util.ts");
import type { ContinuationHooks, SpawnedAgent, ChunkHandler } from "./agent-types.ts";
import type { ContinuationTrigger } from "../shared/types.ts";

// Safety net for the whole file: several tests below arm a REAL
// notification-triggered watchdog (a real `setTimeout`, per
// `armContinuationWatchdog` — see claude-session-tailer.ts). Every such test cancels
// its own timer explicitly (see `clearArmedWatchdog` below), but shrinking
// the default window here too means a test that forgets can't leave a real
// ~10-minute timer pending past this file's run — which would otherwise
// block `bun test`'s process exit rather than just failing an assertion.
// Restored in `afterAll` so it can't leak into a sibling test file.
const prevWatchdogMs = setContinuationWatchdogMs(50);
if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  setContinuationWatchdogMs(prevWatchdogMs);
});

// ─── fixtures ───────────────────────────────────────────────────────────

interface Recorded { stream: string; data: string; uuid?: string }
function recorder() {
  const out: Recorded[] = [];
  return {
    out,
    onChunk: ((stream, data, uuid) => out.push({ stream, data, uuid })) as ChunkHandler,
  };
}

function freshSession(): { taskId: string; jsonlPath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-continuation-sess-"));
  const jsonlPath = path.join(dir, `${randomUUID()}.jsonl`);
  writeFileSync(jsonlPath, "");
  return { taskId: randomUUID(), jsonlPath };
}

/** An assistant line that claims to end the turn (`stop_reason: "end_turn"`). */
function endTurnLineId(text: string, id: string, uuid?: string): string {
  return JSON.stringify({
    type: "assistant",
    uuid,
    message: { id, content: [{ type: "text", text }], stop_reason: "end_turn" },
  }) + "\n";
}

/** An assistant line still mid-turn (`stop_reason: "tool_use"`) — this is the
 *  shape `isContinuationContentEvent` treats as genuine new content regardless
 *  of stop_reason (it checks `evt.type === "assistant"` unconditionally), so
 *  it can't itself be mistaken for a turn resolution in the same dispatch. */
function assistantLineId(text: string, id: string, uuid?: string): string {
  return JSON.stringify({
    type: "assistant",
    uuid,
    message: { id, content: [{ type: "text", text }], stop_reason: "tool_use" },
  }) + "\n";
}

/** Synthetic `<task-notification>` breadcrumb claude injects as a `user` line
 *  after a background agent/command finishes. `isContinuationContentEvent`
 *  filters this out (`origin.kind === "task-notification"`) so it must never
 *  itself trigger continuation adoption — only the real content line that
 *  follows should. */
function taskNotificationLine(taskTag: string, uuid?: string): string {
  return JSON.stringify({
    type: "user",
    uuid,
    origin: { kind: "task-notification" },
    message: { content: `<task-notification><task-id>${taskTag}</task-id></task-notification>` },
  }) + "\n";
}

/** The `queue-operation` shape claude also uses to report a background
 *  command/agent's completion. `isContinuationContentEvent` returns false for
 *  any non-assistant/non-user event type, so this must not trigger adoption
 *  either. */
function queueOperationLine(content: string, uuid?: string): string {
  return JSON.stringify({ type: "queue-operation", operation: "enqueue", uuid, content }) + "\n";
}

/** Resolve a fresh session's first turn via a normal end_turn, leaving the
 *  session idle (empty turnQueue, no pending) — the state a post-end_turn
 *  background-task auto-resume finds the session in. */
async function resolveFirstTurn(
  state: ReturnType<typeof __forTest.installSession>,
  jsonlPath: string,
): Promise<Recorded[]> {
  const first = recorder();
  const done = __forTest.pushTurnSlot(state, first.onChunk);
  appendFileSync(jsonlPath, endTurnLineId("first turn done", "msg-1", "uuid-1"));
  __forTest.flushSync(state);
  await expect(done).resolves.toBe(0);
  expect(state.turnQueue.length).toBe(0);
  return first.out;
}

/** Install a factory for the duration of `body`, always restoring whatever
 *  was previously installed — required so a leaked factory can't strand
 *  every later test file in the shared bun test process (the file's own doc
 *  comment on `setContinuationRunFactory` calls this out explicitly). */
async function withContinuationFactory<T>(
  factory: (taskId: string, trigger?: ContinuationTrigger) => ContinuationHooks | null,
  body: () => Promise<T> | T,
): Promise<T> {
  const prev = setContinuationRunFactory(factory);
  try {
    return await body();
  } finally {
    setContinuationRunFactory(prev);
  }
}

/** Cancel any real (armed) watchdog timer on `state` directly, bypassing the
 *  normal SUT clear path. A per-test cleanup companion to the module-level
 *  `setContinuationWatchdogMs` shrink above — call this in a `finally` for
 *  any test that arms a notification-triggered watchdog and doesn't already
 *  let it resolve/clear itself (via content arriving, a real end_turn, or an
 *  explicit `__forTest.fireContinuationWatchdog` call), so no real timer
 *  outlives the test. */
function clearArmedWatchdog(state: ReturnType<typeof __forTest.installSession>): void {
  const wd = __forTest.getContinuationWatchdog(state);
  if (wd) clearTimeout(wd.timer);
}

// ─── tests ──────────────────────────────────────────────────────────────

test.skipIf(AGETOR_WINDOWS_SKIP)("a genuinely-new assistant content line after a resolved turn adopts a continuation exactly once, onAdopted before the first chunk", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);

    const order: string[] = [];
    const calls: string[] = [];
    const cont = recorder();
    let adoptedHandle: SpawnedAgent | null = null;

    await withContinuationFactory(
      (tid) => {
        calls.push(tid);
        return {
          onChunk: (stream, data, uuid) => {
            order.push("chunk");
            cont.onChunk(stream, data, uuid);
          },
          onAdopted: (handle) => {
            order.push("adopted");
            adoptedHandle = handle;
          },
        };
      },
      () => {
        // The auto-resume: no turn in flight, queue empty, genuinely new content.
        appendFileSync(jsonlPath, assistantLineId("continuing after background task", "msg-2", "uuid-2"));
        __forTest.flushSync(state);
      },
    );

    expect(calls).toEqual([taskId]); // factory called exactly once for this taskId
    expect(order[0]).toBe("adopted"); // onAdopted fires before the first chunk
    expect(order).toContain("chunk");
    expect(cont.out.some((r) => r.data === "continuing after background task")).toBe(true);
    expect(adoptedHandle).not.toBeNull();
    // The adopted slot is now the live turn.
    expect(state.turnQueue.length).toBe(1);
    // Content-triggered adoption needs no watchdog — real content already
    // arrived, so there's nothing to wait for (contrast with the
    // notification-triggered adoption tests below, which DO arm one).
    expect(__forTest.getContinuationWatchdog(state)).toBeNull();
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("the adopted continuation resolves via the normal end_turn path", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);

    const cont = recorder();
    let handle: SpawnedAgent | null = null;

    const prev = setContinuationRunFactory(() => ({
      onChunk: cont.onChunk,
      onAdopted: (h) => { handle = h; },
    }));
    try {
      appendFileSync(jsonlPath, assistantLineId("continuing after background task", "msg-2", "uuid-2"));
      __forTest.flushSync(state);
      expect(handle).not.toBeNull();
      expect(state.turnQueue.length).toBe(1);

      // The continuation's own end_turn resolves it — same staging/idle-fire
      // semantics as any other turn (flushSync force-resolves the staged
      // end_turn immediately, as in the existing queue-test conventions).
      appendFileSync(jsonlPath, endTurnLineId("continuation done", "msg-2", "uuid-3"));
      __forTest.flushSync(state);

      await expect(handle!.done).resolves.toBe(0);
      expect(state.turnQueue.length).toBe(0);
      expect(cont.out.some((r) => r.data === "continuation done")).toBe(true);
    } finally {
      setContinuationRunFactory(prev);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("N32: the factory is told when the line that opens a continuation was written", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);
    const seen: Array<number | undefined> = [];
    const prev = setContinuationRunFactory(((_taskId: string, _trigger: unknown, lineAt?: number) => {
      seen.push(lineAt);
      return null;
    }) as never);
    try {
      const line = JSON.parse(assistantLineId("continuing", "msg-9", "uuid-9")) as Record<string, unknown>;
      appendFileSync(jsonlPath, `${JSON.stringify({ ...line, timestamp: "2026-01-02T03:04:05.000Z" })}\n`);
      __forTest.flushSync(state);
      expect(seen).toEqual([Date.parse("2026-01-02T03:04:05.000Z")]);
    } finally {
      setContinuationRunFactory(prev);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("replayed (deduped) lines do not trigger the factory even when they'd otherwise qualify as new content", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);

    // Simulate this line having already been dispatched in a prior process —
    // pre-seed the dedup set the way reattach does.
    state.seenLineUuids.add("uuid-2");

    let calls = 0;
    const prev = setContinuationRunFactory(() => {
      calls++;
      return { onChunk: () => {}, onAdopted: () => {} };
    });
    try {
      appendFileSync(jsonlPath, assistantLineId("this looks new but isn't", "msg-2", "uuid-2"));
      __forTest.flushSync(state);

      expect(calls).toBe(0);
      // No slot was pushed — the dedup path returns before continuation
      // adoption is even considered.
      expect(state.turnQueue.length).toBe(0);
    } finally {
      setContinuationRunFactory(prev);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a /effort local-command's <command-name> line and its <local-command-stdout> twin do NOT adopt a continuation, even with an empty turnQueue and a factory installed — both chunks still reach lastChunk", async () => {
  // wave-5 regression pin: isContinuationContentEvent excludes BOTH
  // local-command twins (parseLocalCommandLine / isLocalCommandStdoutEvent),
  // specifically so a /model or /effort the user types into a session (which
  // pushes no turn slot) can flip the setting on an IDLE task
  // without maybeAdoptContinuation mistaking claude's own command-echo lines
  // for genuine new content and adopting a phantom run that can never settle
  // (see this function's doc comment in claude-session-tailer.ts — the observed bug
  // sat `running` for 6 minutes). Contrast the assistant-content adoption
  // test above, which pins the positive case this negative case guards.
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    const firstOut = await resolveFirstTurn(state, jsonlPath);

    let calls = 0;
    const prev = setContinuationRunFactory((tid) => {
      calls++;
      return { onChunk: () => {}, onAdopted: () => {} };
    });
    try {
      appendFileSync(
        jsonlPath,
        JSON.stringify({
          type: "user",
          uuid: "cont-cmd-1",
          message: {
            role: "user",
            content:
              "<command-name>/effort</command-name>\n<command-message>effort</command-message>\n<command-args>high</command-args>",
          },
        }) + "\n",
      );
      __forTest.flushSync(state);

      expect(calls).toBe(0);
      expect(state.turnQueue.length).toBe(0);

      appendFileSync(
        jsonlPath,
        JSON.stringify({
          type: "user",
          uuid: "cont-cmd-2",
          message: {
            role: "user",
            content:
              "<local-command-stdout>Set effort level to high (saved as your default for new sessions)</local-command-stdout>",
          },
        }) + "\n",
      );
      __forTest.flushSync(state);

      expect(calls).toBe(0); // still never adopted — no slot was ever pushed
      expect(state.turnQueue.length).toBe(0);
      // Both lines still reach the session — routed via the hangover
      // lastChunk (the first turn's own recorder), exactly like the ordinary
      // "factory returning null" / "no factory installed" cases below.
      expect(firstOut.some((r) => r.data.includes("<command-name>/effort</command-name>"))).toBe(true);
      expect(firstOut.some((r) => r.data.includes("<local-command-stdout>Set effort level to high"))).toBe(true);
    } finally {
      setContinuationRunFactory(prev);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

// ─── notification-triggered adoption (docs/plans/adopt-continuation-on-task-notification.md §3) ──
//
// `maybeAdoptContinuation`'s eligibility is now `isContinuationContentEvent(evt)
// || taskNotificationContent(evt) !== null` — a task-notification line is
// itself an adoption trigger (not just a precursor the model must "confirm"
// with real content), specifically so the card snaps to `running` for the
// whole extended-thinking window that can precede the first content line.
// Adoption on a notification also arms `CONTINUATION_WATCHDOG_MS` — see the
// watchdog section further below.

test.skipIf(AGETOR_WINDOWS_SKIP)("a provably-new task-notification line with no turn in flight adopts a continuation, arms the watchdog, and routes both the breadcrumb and subsequent content through the adopted slot", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);

    let calls = 0;
    const cont = recorder();
    let adoptedHandle: SpawnedAgent | null = null;
    const prev = setContinuationRunFactory((tid) => {
      calls++;
      expect(tid).toBe(taskId);
      return { onChunk: cont.onChunk, onAdopted: (h) => { adoptedHandle = h; } };
    });
    try {
      appendFileSync(jsonlPath, taskNotificationLine("agent-123", "uuid-notif"));
      __forTest.flushSync(state);

      expect(calls).toBe(1);
      expect(adoptedHandle).not.toBeNull();
      expect(state.turnQueue.length).toBe(1); // adopted slot pushed, no turn resolved yet

      // The notification line itself is not silent — it routes through the
      // now-adopted slot as a status breadcrumb (mapParsedEventToChunks'
      // `user`/`origin.kind=task-notification` case: no `<summary>` tag in
      // this fixture, so it falls back to the generic message).
      expect(cont.out.some((r) => r.stream === "status" && r.data === "background task completed")).toBe(true);

      // Notification-triggered adoption is a bet that claude will keep
      // talking — unlike content-triggered adoption, it arms a watchdog.
      const armed = __forTest.getContinuationWatchdog(state);
      expect(armed).not.toBeNull();
      expect(armed!.slot).toBe(state.turnQueue[0]!);

      // Genuine content then arrives on the adopted slot...
      appendFileSync(jsonlPath, assistantLineId("continuing after background task", "msg-2", "uuid-2"));
      __forTest.flushSync(state);

      expect(calls).toBe(1); // still exactly one adoption — no re-adopt on content
      expect(cont.out.some((r) => r.data === "continuing after background task")).toBe(true);
      // ...which proves the continuation is real and clears the watchdog.
      expect(__forTest.getContinuationWatchdog(state)).toBeNull();
    } finally {
      setContinuationRunFactory(prev);
      clearArmedWatchdog(state);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a queue-operation breadcrumb — the other task-notification shape — also adopts a continuation with a watchdog armed, exactly like the user/origin shape", async () => {
  // `taskNotificationContent` treats `queue-operation`/`enqueue` and
  // `user`/`origin.kind=task-notification` as the SAME signal (see its
  // doc comment: "one of the two shapes claude uses to report a background
  // command/agent's completion") — both are meant to arm the watchdog and
  // pull the card to `running` for the extended-thinking window. This
  // supersedes an earlier assumption (encoded in this file's previous
  // version) that queue-operation breadcrumbs never adopt; empirically,
  // `maybeAdoptContinuation`'s eligibility check
  // (`isContinuationContentEvent(evt) || taskNotificationContent(evt) !== null`)
  // is satisfied by a queue-operation/enqueue line with string `content`,
  // and this test pins that down against the real implementation rather
  // than the earlier assumption.
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);

    let calls = 0;
    let adoptedHandle: SpawnedAgent | null = null;
    const prev = setContinuationRunFactory((tid) => {
      calls++;
      expect(tid).toBe(taskId);
      return { onChunk: () => {}, onAdopted: (h) => { adoptedHandle = h; } };
    });
    try {
      appendFileSync(
        jsonlPath,
        queueOperationLine("<task-notification><task-id>agent-456</task-id></task-notification>", "uuid-qop"),
      );
      __forTest.flushSync(state);

      expect(calls).toBe(1);
      expect(adoptedHandle).not.toBeNull();
      expect(state.turnQueue.length).toBe(1);
      expect(__forTest.getContinuationWatchdog(state)).not.toBeNull();
    } finally {
      setContinuationRunFactory(prev);
      clearArmedWatchdog(state);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("T33 F-B: a message of ours recorded as a plain queue-operation enqueue is not a finished background task and opens no continuation", async () => {
  // In an SDK session every message we send is written as `queue-operation` / `enqueue` with plain text and no uuid.
  // Taking it for a task notification opened a phantom continuation run after a reopen.
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);
    let calls = 0;
    const prev = setContinuationRunFactory(() => {
      calls++;
      return { onChunk: () => {}, onAdopted: () => {} };
    });
    try {
      appendFileSync(jsonlPath, queueOperationLine("a follow-up the user typed", undefined));
      __forTest.flushSync(state);
      expect(calls).toBe(0);
      expect(state.turnQueue.length).toBe(0);
      expect(__forTest.getContinuationWatchdog(state)).toBeNull();
    } finally {
      setContinuationRunFactory(prev);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("T33 F-B: a line the driver says is its own message (ownsLine) never adopts a continuation, a notification of another origin does", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);
    state.driver = { ...state.driver, ownsLine: (evt: { uuid?: unknown }) => evt.uuid === "uuid-ours" } as typeof state.driver;
    let calls = 0;
    const prev = setContinuationRunFactory(() => {
      calls++;
      return { onChunk: () => {}, onAdopted: () => {} };
    });
    try {
      appendFileSync(jsonlPath, taskNotificationLine("agent-ours", "uuid-ours"));
      __forTest.flushSync(state);
      expect(calls).toBe(0);
      appendFileSync(jsonlPath, taskNotificationLine("agent-real", "uuid-real"));
      __forTest.flushSync(state);
      expect(calls).toBe(1);
    } finally {
      setContinuationRunFactory(prev);
      clearArmedWatchdog(state);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("an assistant line that shows nothing (an empty thinking block, an unknown block) opens no run; the next line that shows something does", async () => {
  // Nothing of such a line is saved, so a restart that reads the transcript again would open a run for it each time.
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);
    let calls = 0;
    const prev = setContinuationRunFactory(() => {
      calls++;
      return { onChunk: () => {}, onAdopted: () => {} };
    });
    const write = (block: object): void => {
      appendFileSync(jsonlPath, JSON.stringify({ type: "assistant", uuid: crypto.randomUUID(), message: { id: "msg_silent", role: "assistant", content: [block] } }) + "\n");
      __forTest.flushSync(state);
    };
    try {
      write({ type: "thinking", thinking: "", signature: "c2ln" });
      write({ type: "a_block_of_a_later_claude" });
      expect(calls).toBe(0);
      expect(state.turnQueue.length).toBe(0);
      write({ type: "tool_use", id: "t1", name: "Read", input: {} });
      expect(calls).toBe(1);
    } finally {
      setContinuationRunFactory(prev);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a task-notification line whose uuid was already seen (reattach replay) does not trigger the factory", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);

    // Simulate this notification line having already been dispatched in a
    // prior process — pre-seed the dedup set the way reattach does (same
    // technique the existing content-line replay test above uses).
    state.seenLineUuids.add("uuid-replayed-notif");

    let calls = 0;
    const prev = setContinuationRunFactory(() => {
      calls++;
      return { onChunk: () => {}, onAdopted: () => {} };
    });
    try {
      appendFileSync(jsonlPath, taskNotificationLine("agent-replayed", "uuid-replayed-notif"));
      __forTest.flushSync(state);

      expect(calls).toBe(0);
      expect(state.turnQueue.length).toBe(0);
      expect(__forTest.getContinuationWatchdog(state)).toBeNull();
    } finally {
      setContinuationRunFactory(prev);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a second task-notification line while the watchdog is already armed resets it (same slot, fresh timer) instead of re-adopting", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);

    let calls = 0;
    const prev = setContinuationRunFactory(() => {
      calls++;
      return { onChunk: () => {}, onAdopted: () => {} };
    });
    try {
      appendFileSync(jsonlPath, taskNotificationLine("agent-first", "uuid-notif-a"));
      __forTest.flushSync(state);
      expect(calls).toBe(1);
      const wd1 = __forTest.getContinuationWatchdog(state);
      expect(wd1).not.toBeNull();

      appendFileSync(jsonlPath, taskNotificationLine("agent-second", "uuid-notif-b"));
      __forTest.flushSync(state);

      expect(calls).toBe(1); // no re-adoption — the eligibility guard rejects
      // it anyway (turnQueue is non-empty), so maybeAdoptContinuation's
      // early "reset, don't re-adopt" branch is what actually runs.
      const wd2 = __forTest.getContinuationWatchdog(state);
      expect(wd2).not.toBeNull();
      expect(wd2!.slot).toBe(wd1!.slot); // still guarding the SAME continuation
      expect(wd2!.timer).not.toBe(wd1!.timer); // but a fresh timer — the window restarted
      expect(state.turnQueue.length).toBe(1);
    } finally {
      setContinuationRunFactory(prev);
      clearArmedWatchdog(state);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

// ─── continuation watchdog: fire + stale-fire guards ───────────────────────

test.skipIf(AGETOR_WINDOWS_SKIP)("the continuation watchdog firing settles the adopted turn as succeeded, emitting the settle-status chunk through the normal end-turn path", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);

    const cont = recorder();
    let handle: SpawnedAgent | null = null;
    const prev = setContinuationRunFactory(() => ({
      onChunk: cont.onChunk,
      onAdopted: (h) => { handle = h; },
    }));
    try {
      appendFileSync(jsonlPath, taskNotificationLine("agent-watchdog", "uuid-notif-wd"));
      __forTest.flushSync(state);
      expect(handle).not.toBeNull();
      expect(__forTest.getContinuationWatchdog(state)).not.toBeNull();

      // Drive the destructive branch directly instead of waiting out
      // CONTINUATION_WATCHDOG_MS (real minutes, even at this file's shrunk
      // override) — __forTest exposes fireContinuationWatchdog exactly for
      // deterministic tests like this one.
      __forTest.fireContinuationWatchdog(state);

      expect(cont.out.some((r) =>
        r.stream === "status" && r.data === "no continuation followed the background task; settling",
      )).toBe(true);
      // Resolves through the normal end-turn path (firePendingEndTurn ->
      // popEndOfTurn), same as any other turn completion.
      await expect(handle!.done).resolves.toBe(0);
      expect(state.turnQueue.length).toBe(0);
      expect(__forTest.getContinuationWatchdog(state)).toBeNull();
    } finally {
      setContinuationRunFactory(prev);
      clearArmedWatchdog(state);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("firing the watchdog again after it already settled the turn is a clean no-op (no double resolution)", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);

    let handle: SpawnedAgent | null = null;
    const prev = setContinuationRunFactory(() => ({
      onChunk: () => {},
      onAdopted: (h) => { handle = h; },
    }));
    try {
      appendFileSync(jsonlPath, taskNotificationLine("agent-refire", "uuid-notif-refire"));
      __forTest.flushSync(state);
      expect(handle).not.toBeNull();

      __forTest.fireContinuationWatchdog(state);
      await expect(handle!.done).resolves.toBe(0);
      expect(state.turnQueue.length).toBe(0);
      expect(__forTest.getContinuationWatchdog(state)).toBeNull();

      // Re-fire: `state.continuationWatchdog` is already null (one-shot),
      // so this must be inert — no throw, no further queue mutation.
      expect(() => __forTest.fireContinuationWatchdog(state)).not.toThrow();
      expect(state.turnQueue.length).toBe(0);
    } finally {
      setContinuationRunFactory(prev);
      clearArmedWatchdog(state);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("firing a watchdog whose armed slot is no longer the active turn is a no-op that leaves the new turn untouched", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);

    const prev = setContinuationRunFactory(() => ({ onChunk: () => {}, onAdopted: () => {} }));
    try {
      appendFileSync(jsonlPath, taskNotificationLine("agent-stale-slot", "uuid-notif-stale"));
      __forTest.flushSync(state);
      const armed = __forTest.getContinuationWatchdog(state);
      expect(armed).not.toBeNull();
      expect(state.turnQueue[0]).toBe(armed!.slot);

      // Reproduce the race `fireContinuationWatchdog`'s own doc comment
      // calls out: a timer callback already queued on the event loop when
      // something else advanced the turn queue past the guarded slot, a
      // beat before the timer's own clear could run. Displace the adopted
      // slot and put a DIFFERENT slot at the head WITHOUT going through the
      // normal clear path (which would have nulled `continuationWatchdog`),
      // so the stale reference survives to be fired against a slot that's
      // no longer current.
      const displaced = state.turnQueue.shift();
      expect(displaced).toBe(armed!.slot);
      let bResolved = false;
      const bSlot = { onChunk: () => {}, resolve: () => { bResolved = true; }, reject: () => {} };
      state.turnQueue.push(bSlot as unknown as (typeof state.turnQueue)[number]);

      __forTest.fireContinuationWatchdog(state);

      // Guard tripped on slot identity (`state.turnQueue[0] !== armed.slot`):
      // bSlot is untouched, no double resolution of anything.
      expect(bResolved).toBe(false);
      expect(state.turnQueue.length).toBe(1);
      expect(state.turnQueue[0]).toBe(bSlot);
      // One-shot regardless of outcome: the stale reference is gone either way.
      expect(__forTest.getContinuationWatchdog(state)).toBeNull();
    } finally {
      setContinuationRunFactory(prev);
      clearArmedWatchdog(state);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

// ─── old-run vs adoption interleaving (docs/plans §3 "must verify, not assume") ──
//
// A task-notification line can, in the same dispatch, both (a) confirm a
// staged `pendingEndTurn` from the turn that just ended — the OLD run's
// slot.resolve() runs synchronously, but anything chained on that `done`
// promise via `.then()` only runs as a queued MICROTASK — and (b) itself be
// the adoption trigger for the continuation, whose `onAdopted` hook fires
// synchronously inside the very same `dispatchLine` call. This test pins
// down that ordering guarantee at the session-tailer level: `onAdopted` (and
// the background-task settle handler) provably complete before the OLD
// run's `.then()` ever gets a turn, which is exactly the property
// `dispatchLine`'s own comment relies on ("adopting first means the
// orchestrator's release check sees task.runId already pointing at a
// running continuation run and bails — no `review` flicker").
//
// NOTE: the deeper orchestrator-level assertion — that `attachDoneHandler`'s
// `.then()` on the OLD run actually reads `task.runId` and bails because it
// already points at the new continuation run — needs the real orchestrator
// (DB-backed task.runId, attachDoneHandler), not this file's synthetic
// SessionState harness. Checked `src/bun/orchestrator-continuation.test.ts`
// for overlap: it covers the factory's DB effects (new run row, column
// pull-back, the #92 hold, fold-while-busy) but has no test that races an
// OLD run's done-resolution microtask against a notification-triggered
// adoption on the same line. That combination is NOT covered anywhere
// today — flagged in this file's owning task's summary as a gap for a
// follow-up in orchestrator-continuation.test.ts (out of this file's
// boundary).
test.skipIf(AGETOR_WINDOWS_SKIP)("notification-triggered adoption (onAdopted, settle handler) runs synchronously ahead of the OLD run's done-promise microtask", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    // Stage (but do not fire) an OLD turn's end_turn — driving dispatchLine
    // directly (not flushSync, which unconditionally fires any staged
    // pendingEndTurn after its batch on the assumption a new prompt is about
    // to be queued) reproduces the state a background-task auto-resume
    // finds: the previous line ended the turn, but nothing has confirmed
    // that yet, so the OLD slot is still the turnQueue head.
    const old = recorder();
    const oldDone = __forTest.pushTurnSlot(state, old.onChunk);
    const order: string[] = [];
    void oldDone.then(() => order.push("old-run-then")).catch(() => {});

    __forTest.dispatchLine(state, endTurnLineId("old run's last line", "msg-old", "uuid-old"));
    expect(state.turnQueue.length).toBe(1); // staged, not fired

    const settleCalls: string[] = [];
    const prevSettle = setBackgroundTaskSettledHandler((_tid, agentId) => {
      settleCalls.push(agentId);
      order.push("settle-handler");
    });
    const prevFactory = setContinuationRunFactory(() => ({
      onChunk: () => {},
      onAdopted: () => { order.push("adopted"); },
    }));
    try {
      // ONE line both confirms the staged end_turn (staging block, fires
      // synchronously, popping the OLD slot and scheduling its resolve as a
      // microtask) AND is itself a fresh task-notification (adoption
      // trigger, which dispatchLine runs BEFORE the settle block). All of
      // that happens synchronously inside this single call.
      __forTest.dispatchLine(state, taskNotificationLine("agent-interleave", "uuid-notif-interleave"));

      // Synchronous work is done; the OLD run's .then() has NOT run yet —
      // it's still sitting in the microtask queue behind this call.
      expect(order).toEqual(["adopted", "settle-handler"]);
      expect(settleCalls).toEqual(["agent-interleave"]);

      // Now let microtasks drain.
      await Promise.resolve();
      await Promise.resolve();

      expect(order).toEqual(["adopted", "settle-handler", "old-run-then"]);
      await expect(oldDone).resolves.toBe(0);
    } finally {
      setContinuationRunFactory(prevFactory);
      setBackgroundTaskSettledHandler(prevSettle);
      clearArmedWatchdog(state);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a task-notification breadcrumb immediately followed by genuine content in the same batch: adoption happens on the breadcrumb, the content line does not re-adopt", async () => {
  // Previously (pre adopt-on-notification) this scenario adopted on the
  // content line, since the breadcrumb alone wasn't eligible. Now the
  // breadcrumb itself adopts — this test pins down that a content line
  // arriving in the SAME flushSync batch right behind it is a no-op for the
  // factory (maybeAdoptContinuation's `state.turnQueue.length !== 0` guard
  // rejects it — the queue is already non-empty from the breadcrumb's
  // adoption) while still delivering the content to the adopted slot and
  // clearing its watchdog.
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);

    const calls: string[] = [];
    const cont = recorder();
    const prev = setContinuationRunFactory((tid) => {
      calls.push(tid);
      return { onChunk: cont.onChunk, onAdopted: () => {} };
    });
    try {
      // Notification breadcrumb, then the real auto-resumed content, in one batch.
      appendFileSync(jsonlPath, taskNotificationLine("agent-789", "uuid-notif-2"));
      appendFileSync(jsonlPath, assistantLineId("resuming after the background task", "msg-3", "uuid-4"));
      __forTest.flushSync(state);

      expect(calls).toEqual([taskId]); // adopted exactly once, not twice
      expect(cont.out.some((r) => r.stream === "status" && r.data === "background task completed")).toBe(true);
      expect(cont.out.some((r) => r.data === "resuming after the background task")).toBe(true);
      // The content line (dispatched to the same, already-adopted slot in
      // this same batch) clears the watchdog the breadcrumb armed.
      expect(__forTest.getContinuationWatchdog(state)).toBeNull();
    } finally {
      setContinuationRunFactory(prev);
      clearArmedWatchdog(state);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("factory returning null falls back to legacy lastChunk routing — no throw, chunks still delivered", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    const firstOut = await resolveFirstTurn(state, jsonlPath);

    let calls = 0;
    const prev = setContinuationRunFactory((_tid) => {
      calls++;
      return null;
    });
    try {
      expect(() => {
        appendFileSync(jsonlPath, assistantLineId("no factory adoption here", "msg-2", "uuid-2"));
        __forTest.flushSync(state);
      }).not.toThrow();

      expect(calls).toBe(1); // factory WAS consulted...
      expect(state.turnQueue.length).toBe(0); // ...but declined, so no slot was pushed
      // ...and the line still routed through the pre-existing lastChunk
      // hangover (the first turn's own recorder, per popEndOfTurn).
      expect(firstOut.some((r) => r.data === "no factory adoption here")).toBe(true);
    } finally {
      setContinuationRunFactory(prev);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

// ─── F1: __rebuild__ settle-block guard ────────────────────────────────
//
// `rebuildEventsFromJsonl` drives `dispatchLine` against a synthetic
// SessionState keyed `taskId: "__rebuild__"` to re-emit a finished session's
// JSONL for a UI replay — a read-only operation. The background-task/agent
// settle block in `dispatchLine` (which calls
// `setBackgroundTaskSettledHandler`'s installed hook) must not run for that
// synthetic state: `markSettledById` keys on agentId alone with no taskId
// scoping, so firing it from a rebuild would settle a REAL subagent row.

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine's background-task settle block is skipped for the synthetic __rebuild__ state", () => {
  const { jsonlPath } = freshSession();
  const rebuildState = __forTest.installSession("__rebuild__", jsonlPath);
  const calls: Array<{ taskId: string; agentId: string }> = [];
  const prev = setBackgroundTaskSettledHandler((tid, agentId) => {
    calls.push({ taskId: tid, agentId });
  });
  try {
    __forTest.dispatchLine(rebuildState, taskNotificationLine("agent-rebuild"));
    expect(calls).toEqual([]);
  } finally {
    setBackgroundTaskSettledHandler(prev);
    __forTest.uninstallSession("__rebuild__");
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine's background-task settle block still fires for a normal (non-rebuild) session state", () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  const calls: Array<{ taskId: string; agentId: string }> = [];
  const prev = setBackgroundTaskSettledHandler((tid, agentId) => {
    calls.push({ taskId: tid, agentId });
  });
  try {
    __forTest.dispatchLine(state, taskNotificationLine("agent-normal"));
    expect(calls).toEqual([{ taskId, agentId: "agent-normal" }]);
  } finally {
    setBackgroundTaskSettledHandler(prev);
    __forTest.uninstallSession(taskId);
  }
});

// ─── Phase 8: uuid-less queue-operation notifications (verified latent bug) ──
//
// `queue-operation` lines carry `uuid: null` by design — the PRIMARY shape
// current claude uses for background-task completion. Before this fix,
// `maybeAdoptContinuation`'s replay guard (`if (uuid && state.seenLineUuids
// .has(uuid)) return;`) never blocked a falsy uuid, so a REPLAYED
// queue-operation line (boot reattach re-reads the JSONL from offset 0)
// dispatched onto an idle queue re-triggered the continuation factory —
// spawning a phantom continuation run for activity that already happened.
// `syntheticNotificationUuid` closes the hole by deriving a deterministic
// key from the notification's own content.

test.skipIf(AGETOR_WINDOWS_SKIP)("a replayed queue-operation notification line (uuid: null) adopts a continuation exactly once, not twice", () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    let calls = 0;
    const prev = setContinuationRunFactory((tid) => {
      calls++;
      expect(tid).toBe(taskId);
      return { onChunk: () => {}, onAdopted: () => {} };
    });
    try {
      // No uuid arg — reproduces the real claude 2.1.x shape (`uuid: null`),
      // not the earlier tests' explicit "uuid-qop" fixture uuid.
      const line = queueOperationLine(
        "<task-notification><task-id>agent-replay-dup</task-id></task-notification>",
      );

      __forTest.dispatchLine(state, line);
      expect(calls).toBe(1);
      expect(state.turnQueue.length).toBe(1);

      // Boot reattach re-reads the JSONL from offset 0 — the exact same
      // bytes are dispatched a second time. Without a synthetic uuid
      // standing in for the null real uuid, this looked like a brand-new
      // line and adopted a second, phantom continuation run.
      __forTest.dispatchLine(state, line);

      expect(calls).toBe(1); // still exactly one — the replay is a no-op
      expect(state.turnQueue.length).toBe(1);
    } finally {
      setContinuationRunFactory(prev);
      clearArmedWatchdog(state);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("reattach-style: pre-seeding seenLineUuids with a queue-operation line's synthetic uuid suppresses adoption but the settle signal still fires", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);

    const content = "<task-notification><task-id>agent-reattach-seed</task-id></task-notification>";
    // Mirrors how reattach seeds seenLineUuids from run_events.line_uuid —
    // the synthetic key computed the same way `dispatchLine` derives it.
    state.seenLineUuids.add(__forTest.syntheticNotificationUuid(content));

    let calls = 0;
    const prevFactory = setContinuationRunFactory(() => {
      calls++;
      return { onChunk: () => {}, onAdopted: () => {} };
    });
    const settleCalls: string[] = [];
    const prevSettle = setBackgroundTaskSettledHandler((_tid, agentId) => {
      settleCalls.push(agentId);
    });
    try {
      __forTest.dispatchLine(state, queueOperationLine(content));

      expect(calls).toBe(0); // adoption suppressed — this key is already "seen"
      expect(state.turnQueue.length).toBe(0);
      // The settle block runs BEFORE the dedup early-return by design (see
      // dispatchLine's comment) — a reattach replay may be the only chance
      // to learn a background agent settled while the process was down, and
      // markSettledById is idempotent — so it must still fire here.
      expect(settleCalls).toEqual(["agent-reattach-seed"]);
    } finally {
      setContinuationRunFactory(prevFactory);
      setBackgroundTaskSettledHandler(prevSettle);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("the status breadcrumb for a uuid-less queue-operation notification carries the synthetic uuid as its lineUuid", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    // No factory installed → falls back to lastChunk routing (the first
    // turn's own recorder), same convention as the "factory returning null"
    // / "no factory installed" tests above.
    const firstOut = await resolveFirstTurn(state, jsonlPath);

    const content = "<task-notification><task-id>agent-breadcrumb</task-id></task-notification>";
    const expectedUuid = __forTest.syntheticNotificationUuid(content);

    appendFileSync(jsonlPath, queueOperationLine(content));
    __forTest.flushSync(state);

    const breadcrumb = firstOut.find((r) => r.stream === "status" && r.data === "background task completed");
    expect(breadcrumb).toBeDefined();
    expect(breadcrumb!.uuid).toBe(expectedUuid);
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("with no factory installed at all, behavior is identical to pre-change: no calls, routes via lastChunk", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    const firstOut = await resolveFirstTurn(state, jsonlPath);

    // Deliberately do NOT install a factory — confirms the module-level
    // default (null, unset by any earlier test) leaves dispatch unchanged.
    appendFileSync(jsonlPath, assistantLineId("plain trailing content, no adoption seam active", "msg-2", "uuid-2"));
    __forTest.flushSync(state);

    expect(state.turnQueue.length).toBe(0);
    expect(firstOut.some((r) => r.data === "plain trailing content, no adoption seam active")).toBe(true);
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

// ─── compaction lines + per-trigger wording (docs/plans/claude-code-placeholder.md P7/P8/P9) ──
//
// Claude compacts an idle session ~54 min after its last turn and writes a
// `user` summary line (`isCompactSummary` + `isVisibleInTranscriptOnly`), a
// `compact_boundary` system line and an `informational` notice. None of them
// is claude continuing work, so none may adopt a phantom continuation run.

/** ~2 KB synthetic markdown body, standing in for claude's compaction summary. */
function syntheticSummaryBody(): string {
  const para =
    "## Section\n- Synthetic bullet describing earlier work in this session.\n- Another synthetic bullet.\n\n";
  let out = "This session is being continued from a previous conversation.\n\n";
  while (out.length < 2048) out += para;
  return out;
}

/** Install a counting factory that records `(taskId, trigger)` per call. */
function countingFactory(cont: ReturnType<typeof recorder>) {
  const calls: Array<{ taskId: string; trigger: ContinuationTrigger | undefined }> = [];
  const factory = (taskId: string, trigger?: ContinuationTrigger): ContinuationHooks => {
    calls.push({ taskId, trigger });
    return { onChunk: cont.onChunk, onAdopted: () => {} };
  };
  return { calls, factory };
}

test.skipIf(AGETOR_WINDOWS_SKIP)("a compaction-summary user line (isCompactSummary + isVisibleInTranscriptOnly, ~2 KB) does NOT adopt, and reaches lastChunk as compaction_summary, never user", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    const firstOut = await resolveFirstTurn(state, jsonlPath);
    const cont = recorder();
    const { calls, factory } = countingFactory(cont);
    const body = syntheticSummaryBody();
    expect(body.length).toBeGreaterThanOrEqual(2048);

    await withContinuationFactory(factory, () => {
      appendFileSync(
        jsonlPath,
        JSON.stringify({
          type: "user",
          uuid: "uuid-summary",
          isCompactSummary: true,
          isVisibleInTranscriptOnly: true,
          message: { role: "user", content: body },
        }) + "\n",
      );
      __forTest.flushSync(state);
    });

    expect(calls).toEqual([]);
    expect(state.turnQueue.length).toBe(0);
    expect(__forTest.turnInFlight(state)).toBe(false);
    expect(cont.out).toEqual([]);

    const summaries = firstOut.filter((r) => r.stream === "compaction_summary");
    expect(summaries.length).toBe(1);
    expect(summaries[0]!.data).toBe(body);
    expect(summaries[0]!.uuid).toBe("uuid-summary");
    expect(firstOut.some((r) => r.stream === "user" && r.data.includes("This session is being continued"))).toBe(false);
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a user line with only isVisibleInTranscriptOnly does NOT adopt but still reaches lastChunk as a user chunk", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    const firstOut = await resolveFirstTurn(state, jsonlPath);
    const cont = recorder();
    const { calls, factory } = countingFactory(cont);

    await withContinuationFactory(factory, () => {
      appendFileSync(
        jsonlPath,
        JSON.stringify({
          type: "user",
          uuid: "uuid-vis-only",
          isVisibleInTranscriptOnly: true,
          message: { role: "user", content: "transcript-only synthetic note" },
        }) + "\n",
      );
      __forTest.flushSync(state);
    });

    expect(calls).toEqual([]);
    expect(state.turnQueue.length).toBe(0);
    expect(firstOut.some((r) => r.stream === "user" && r.data === "transcript-only synthetic note")).toBe(true);
    expect(firstOut.some((r) => r.stream === "compaction_summary")).toBe(false);
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("compact_boundary and the informational compaction notice with no turn open do NOT adopt; both reach lastChunk as status lines", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    const firstOut = await resolveFirstTurn(state, jsonlPath);
    const cont = recorder();
    const { calls, factory } = countingFactory(cont);

    await withContinuationFactory(factory, () => {
      appendFileSync(
        jsonlPath,
        JSON.stringify({
          type: "system",
          subtype: "compact_boundary",
          uuid: "uuid-boundary",
          compactMetadata: { trigger: "auto", preTokens: 450162, postTokens: 8613 },
        }) + "\n",
      );
      appendFileSync(
        jsonlPath,
        JSON.stringify({
          type: "system",
          subtype: "informational",
          level: "notice",
          uuid: "uuid-notice",
          content: "Compacted while idle, before the prompt cache expired",
        }) + "\n",
      );
      __forTest.flushSync(state);
    });

    expect(calls).toEqual([]);
    expect(state.turnQueue.length).toBe(0);
    expect(__forTest.turnInFlight(state)).toBe(false);
    expect(firstOut.some((r) => r.stream === "status" && r.data === "context compacted · 450k → 8.6k tokens")).toBe(true);
    expect(firstOut.some((r) => r.stream === "status" && r.data === "Compacted while idle, before the prompt cache expired")).toBe(true);
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a plain terminal-typed user line adopts a continuation with trigger \"user\"", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);
    const cont = recorder();
    const { calls, factory } = countingFactory(cont);

    await withContinuationFactory(factory, () => {
      appendFileSync(
        jsonlPath,
        JSON.stringify({
          type: "user",
          uuid: "uuid-typed",
          message: { role: "user", content: "typed straight into the terminal" },
        }) + "\n",
      );
      __forTest.flushSync(state);
    });

    expect(calls).toEqual([{ taskId, trigger: "user" }]);
    expect(state.turnQueue.length).toBe(1);
    expect(cont.out.some((r) => r.stream === "user" && r.data === "typed straight into the terminal")).toBe(true);
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

/** Adopt off one `user` line with the given `message.content`, returning the
 *  recorded factory calls (code review low finding 2: only human content
 *  reads as "turn started from the terminal"). */
async function triggerForUserContent(content: unknown, uuid: string) {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);
    const cont = recorder();
    const { calls, factory } = countingFactory(cont);
    await withContinuationFactory(factory, () => {
      appendFileSync(jsonlPath, JSON.stringify({ type: "user", uuid, message: { role: "user", content } }) + "\n");
      __forTest.flushSync(state);
    });
    return { taskId, calls };
  } finally {
    __forTest.uninstallSession(taskId);
  }
}

test.skipIf(AGETOR_WINDOWS_SKIP)("a tool_result-only user line adopts with trigger \"assistant\", never \"user\" (claude's own plumbing, not a turn typed in the terminal)", async () => {
  const { taskId, calls } = await triggerForUserContent(
    [{ type: "tool_result", tool_use_id: "toolu_synthetic", content: "exit code 0\nsynthetic output" }],
    "uuid-tool-result",
  );
  expect(calls).toEqual([{ taskId, trigger: "assistant" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a tool_result whose content is an array of text blocks still adopts with trigger \"assistant\"", async () => {
  const { taskId, calls } = await triggerForUserContent(
    [{ type: "tool_result", tool_use_id: "toolu_synthetic", content: [{ type: "text", text: "synthetic result text" }] }],
    "uuid-tool-result-array",
  );
  expect(calls).toEqual([{ taskId, trigger: "assistant" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("an interrupt-marker user line ('[Request interrupted by user]') adopts with trigger \"assistant\", in both string and text-block shapes", async () => {
  const asString = await triggerForUserContent("[Request interrupted by user]", "uuid-interrupt-string");
  expect(asString.calls).toEqual([{ taskId: asString.taskId, trigger: "assistant" }]);
  const asBlock = await triggerForUserContent(
    [{ type: "text", text: "[Request interrupted by user for tool use]" }],
    "uuid-interrupt-block",
  );
  expect(asBlock.calls).toEqual([{ taskId: asBlock.taskId, trigger: "assistant" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a whitespace-only string user line adopts with trigger \"assistant\"", async () => {
  const { taskId, calls } = await triggerForUserContent("   \n  ", "uuid-blank");
  expect(calls).toEqual([{ taskId, trigger: "assistant" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a user line with a human text block (array content) adopts with trigger \"user\"", async () => {
  const { taskId, calls } = await triggerForUserContent(
    [{ type: "text", text: "typed in the terminal as a text block" }],
    "uuid-text-block",
  );
  expect(calls).toEqual([{ taskId, trigger: "user" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a user line mixing a tool_result with a human text block adopts with trigger \"user\"", async () => {
  const { taskId, calls } = await triggerForUserContent(
    [
      { type: "tool_result", tool_use_id: "toolu_synthetic", content: "synthetic output" },
      { type: "text", text: "and a note typed alongside it" },
    ],
    "uuid-mixed",
  );
  expect(calls).toEqual([{ taskId, trigger: "user" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a user line carrying only a pasted image block adopts with trigger \"user\"", async () => {
  const { taskId, calls } = await triggerForUserContent(
    [{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }],
    "uuid-image",
  );
  expect(calls).toEqual([{ taskId, trigger: "user" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("an assistant line adopts a continuation with trigger \"assistant\"", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);
    const cont = recorder();
    const { calls, factory } = countingFactory(cont);

    await withContinuationFactory(factory, () => {
      appendFileSync(jsonlPath, assistantLineId("claude kept going on its own", "msg-2", "uuid-2"));
      __forTest.flushSync(state);
    });

    expect(calls).toEqual([{ taskId, trigger: "assistant" }]);
    expect(state.turnQueue.length).toBe(1);
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a task-notification line adopts a continuation with trigger \"notification\"", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);
    const cont = recorder();
    const { calls, factory } = countingFactory(cont);

    try {
      await withContinuationFactory(factory, () => {
        appendFileSync(jsonlPath, taskNotificationLine("agent-trigger", "uuid-notif-trigger"));
        __forTest.flushSync(state);
      });
      expect(calls).toEqual([{ taskId, trigger: "notification" }]);
      expect(state.turnQueue.length).toBe(1);
    } finally {
      clearArmedWatchdog(state);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

// ─── RC1/RC2: re-entry-guarded synchronous drain ────────────────────────
//
// docs/plans/handoff-identification-fix.md §3.1/§3.2. `drainSessionJsonl`
// pulls in lines already on disk but not yet tailed (so a held task's release
// and a follow-up's fold-vs-mint decision see the file's truth), without ever
// firing a staged end_turn and without re-entering a dispatch loop.

test.skipIf(AGETOR_WINDOWS_SKIP)("drainSessionJsonl: a task-notification line on disk but not yet tailed is adopted by the drain, which returns true", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);
    const cont = recorder();
    const { calls, factory } = countingFactory(cont);
    try {
      await withContinuationFactory(factory, () => {
        // Nothing appended yet: a drain is a clean no-op.
        expect(drainSessionJsonl(taskId)).toBe(false);
        expect(calls).toEqual([]);

        appendFileSync(jsonlPath, taskNotificationLine("agent-drain", "uuid-notif-drain"));
        const before = state.lastJsonlAppendAt;
        expect(drainSessionJsonl(taskId)).toBe(true);
        expect(calls).toEqual([{ taskId, trigger: "notification" }]);
        expect(state.turnQueue.length).toBe(1); // adopted slot
        expect(__forTest.getContinuationWatchdog(state)).not.toBeNull();
        // Mirrors async flush's bookkeeping when it dispatched lines.
        expect(state.lastJsonlAppendAt).toBeGreaterThanOrEqual(before);
        expect(state.lastJsonlAppendAt).toBeGreaterThan(0);

        // The cursor moved: a second drain finds nothing and adopts nothing.
        expect(drainSessionJsonl(taskId)).toBe(false);
        expect(calls.length).toBe(1);
      });
    } finally {
      clearArmedWatchdog(state);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("drainSessionJsonl: no live session for the task is a no-op returning false", () => {
  expect(drainSessionJsonl(randomUUID())).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("drainSessionJsonl never fires a staged pendingEndTurn on an in-flight slot; flushSync still does", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    const rec = recorder();
    const done = __forTest.pushTurnSlot(state, rec.onChunk);
    let resolved = false;
    void done.then(() => { resolved = true; });

    appendFileSync(jsonlPath, endTurnLineId("turn reply", "msg-end", "uuid-end"));
    expect(drainSessionJsonl(taskId)).toBe(true);
    // The end_turn line was dispatched and staged, but not fired.
    expect(rec.out.some((r) => r.data === "turn reply")).toBe(true);
    expect(state.pendingEndTurn).not.toBeNull();
    expect(state.turnQueue.length).toBe(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(resolved).toBe(false);

    // flushSync (no new data) fires the staged end_turn on the same slot.
    __forTest.flushSync(state);
    await expect(done).resolves.toBe(0);
    expect(state.pendingEndTurn).toBeNull();
    expect(state.turnQueue.length).toBe(0);
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("drainSessionJsonl called from inside dispatch (via the background-task-settled hook) is a no-op: no double dispatch, no out-of-order dispatch", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    await resolveFirstTurn(state, jsonlPath);
    const cont = recorder();
    const { factory } = countingFactory(cont);
    const inHook: Array<{ result: boolean; depth: number }> = [];
    const prevSettle = setBackgroundTaskSettledHandler(() => {
      // A later line lands on disk while the outer loop is mid-dispatch (the
      // outer read already advanced the cursor past [A, B]).
      appendFileSync(jsonlPath, assistantLineId("line-C", "msg-c", "uuid-c"));
      const depth = state.dispatchDepth;
      inHook.push({ result: drainSessionJsonl(taskId), depth });
    });
    try {
      await withContinuationFactory(factory, () => {
        appendFileSync(
          jsonlPath,
          taskNotificationLine("agent-reentry", "uuid-notif-reentry")
            + assistantLineId("line-B", "msg-b", "uuid-b"),
        );
        __forTest.flushSync(state);

        // The in-dispatch drain declined: C was NOT dispatched from inside the
        // outer loop (it would have run before B).
        expect(inHook).toEqual([{ result: false, depth: 1 }]);
        const texts = () => cont.out.filter((r) => r.data.startsWith("line-")).map((r) => r.data);
        expect(texts()).toEqual(["line-B"]);
        expect(state.dispatchDepth).toBe(0);

        // Once the outer loop is done the same drain picks C up, exactly once,
        // after B.
        expect(drainSessionJsonl(taskId)).toBe(true);
        expect(texts()).toEqual(["line-B", "line-C"]);
        expect(drainSessionJsonl(taskId)).toBe(false);
      });
    } finally {
      setBackgroundTaskSettledHandler(prevSettle);
      clearArmedWatchdog(state);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("an async flush awaiting its read drops its batch after an intervening drain: each line is dispatched exactly once", async () => {
  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    const rec = recorder();
    void __forTest.pushTurnSlot(state, rec.onChunk).catch(noteBackgroundError);
    appendFileSync(jsonlPath, assistantLineId("only-once", "msg-once", "uuid-once"));

    // Start the async flush: it captures the start offset and suspends on its
    // file read. The drain then consumes the same bytes synchronously.
    const pending = __forTest.flush(state);
    expect(drainSessionJsonl(taskId)).toBe(true);
    await pending;

    expect(rec.out.filter((r) => r.data === "only-once").length).toBe(1);
    expect(state.dispatchDepth).toBe(0);
    // The cursor sits at EOF (no partial tail), so nothing is re-read.
    expect(drainSessionJsonl(taskId)).toBe(false);
    await __forTest.flush(state);
    expect(rec.out.filter((r) => r.data === "only-once").length).toBe(1);
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("sessionHasTurn truth table: false with no session or idle; true for an in-flight slot, a queued slot, a pending reattach listener, or an armed continuation watchdog", async () => {
  // No session at all.
  expect(sessionHasTurn(randomUUID())).toBe(false);

  const { taskId, jsonlPath } = freshSession();
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    // Installed but idle.
    expect(sessionHasTurn(taskId)).toBe(false);

    // In-flight slot (live head slot with a resolver).
    const done = __forTest.pushTurnSlot(state, () => {});
    expect(sessionHasTurn(taskId)).toBe(true);
    appendFileSync(jsonlPath, endTurnLineId("done", "msg-1", "uuid-1"));
    __forTest.flushSync(state);
    await expect(done).resolves.toBe(0);
    expect(sessionHasTurn(taskId)).toBe(false);

    // A queued slot with no resolver is still queued turn state.
    state.turnQueue.push({ onChunk: () => {}, resolve: null, reject: null });
    expect(state.turnQueue[0]!.resolve).toBeNull();
    expect(sessionHasTurn(taskId)).toBe(true);
    state.turnQueue.length = 0;
    expect(sessionHasTurn(taskId)).toBe(false);

    // A pending reattach end-of-turn listener.
    state.onEndOfTurn = () => {};
    expect(sessionHasTurn(taskId)).toBe(true);
    state.onEndOfTurn = null;
    expect(sessionHasTurn(taskId)).toBe(false);

    // An armed continuation watchdog (adopted turn awaiting content): the
    // adopted slot is queued with a resolver, and clearing the queue alone
    // must still leave the watchdog reading as busy.
    const { factory } = countingFactory(recorder());
    try {
      await withContinuationFactory(factory, () => {
        appendFileSync(jsonlPath, taskNotificationLine("agent-has-turn", "uuid-notif-has-turn"));
        __forTest.flushSync(state);
      });
      expect(__forTest.getContinuationWatchdog(state)).not.toBeNull();
      state.turnQueue.length = 0;
      expect(sessionHasTurn(taskId)).toBe(true);
    } finally {
      clearArmedWatchdog(state);
    }
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("review nit: a message of the user's that contains <summary>…</summary> is no 'background task' row; a real notification still is", () => {
  const mapped = (content: string) => {
    const rec = recorder();
    __forTest.mapParsedEventToChunks({ type: "queue-operation", operation: "enqueue", content } as never, rec.onChunk);
    return rec.out.map((r) => r.data);
  };
  expect(mapped("please keep <summary>the plan</summary> in mind")).toEqual([]);
  expect(mapped("<task-notification><task-id>t1</task-id><summary>build done</summary></task-notification>")).toEqual(["background task: build done"]);
});
