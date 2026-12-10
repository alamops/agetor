/**
 * Test helper: the synthetic-session seam of the transcript reader (`claude-session-tailer.ts`). It was the `__forTest`
 * object of the terminal driver; the tests that drove the reader through it keep their cases and now build the state
 * with `makeTailerState` (no backend, so nothing is probed or interrupted) and call the reader's own exports.
 */
import type { ChunkHandler } from "./agent-types.ts";
import {
  checkTurnStall,
  dispatchLine,
  drainSessionFileSync,
  sessionFileHasTurn,
  firePendingEndTurn,
  fireContinuationWatchdog,
  flush,
  flushSync,
  makeTailerState,
  resumeJsonlOffset,
  signalSessionDeath,
  signalSubagentApiError,
  turnInFlight,
  type SessionBackend,
  type TailerState,
} from "./claude-session-tailer.ts";
export * from "./claude-session-tailer.ts";
import { isContinuationContentEvent, mapParsedEventToChunks, syntheticNotificationUuid } from "./claude-transcript.ts";

const sessions = new Map<string, TailerState>();

/** Pull in whatever the session file has gained since the tailer's cursor. False with no installed session. */
export function drainSessionJsonl(taskId: string): boolean {
  const state = sessions.get(taskId);
  return state ? drainSessionFileSync(state) : false;
}

/** Whether the session has any turn activity an idle-only send must not interleave with. False with no installed session. */
export function sessionHasTurn(taskId: string): boolean {
  const state = sessions.get(taskId);
  return state ? sessionFileHasTurn(state) : false;
}

export const __forTest = {
  /** A synthetic session keyed on `taskId`; `backend` defaults to the detached one. */
  installSession(taskId: string, jsonlPath: string, opts: { backend?: SessionBackend } = {}): TailerState {
    const state = makeTailerState({ taskId, jsonlPath, ...(opts.backend ? { backend: opts.backend } : {}) });
    sessions.set(taskId, state);
    return state;
  },
  uninstallSession(taskId: string): void {
    sessions.delete(taskId);
  },
  /** Push a turn slot the way a sender does; resolves with the turn's exit code. */
  pushTurnSlot(state: TailerState, onChunk: ChunkHandler): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      state.limitSignaledThisTurn = false;
      state.turnQueue.push({ onChunk, resolve, reject, slashCommand: null });
    });
  },
  flushSync,
  flush,
  fireContinuationWatchdog,
  syntheticNotificationUuid,
  getContinuationWatchdog(state: TailerState) { return state.continuationWatchdog; },
  dispatchLine,
  firePendingEndTurn,
  checkTurnStall,
  signalSessionDeath,
  signalSubagentApiError,
  turnInFlight,
  resumeJsonlOffset,
  isContinuationContentEvent,
  mapParsedEventToChunks,
};
