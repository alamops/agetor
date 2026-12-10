/**
 * Types every agent driver shares: the stream-chunk callback, the handle a
 * driver returns for a live turn, the hooks that adopt a continuation run, the
 * payload of a local `/model` or `/effort` change and the outcome of a paste
 * into the composer. A leaf module: it imports no driver.
 */

import type { ContinuationTrigger, RunEventStream } from "../shared/types.ts";

/**
 * Stream chunk callback. `lineUuid` is the JSONL line's `uuid` field (claude
 * stamps one per event) when the chunk originates from a JSONL line; it stays
 * undefined for chunks the agetor side synthesises (status banners, stderr,
 * `sendInput` user echoes). The orchestrator's chunk handler forwards it to
 * `runs.appendEvent` as the per-row dedup key — that's what makes re-reading
 * JSONL from offset 0 on reattach idempotent.
 */
export type ChunkHandler = (stream: RunEventStream, data: string, lineUuid?: string) => void;

export interface SpawnedAgent {
  /** Interrupt the in-progress turn. Does not destroy the session. */
  kill: () => void;
  /** Send a new user prompt. Returns false when the session no longer exists. */
  writeInput: (line: string) => boolean;
  /**
   * Resolves with 0 on the next `stop_reason: "end_turn"` after this turn
   * was sent. Rejects with an Error when the session dies before completing,
   * or when JSONL discovery fails on the initial spawn.
   */
  done: Promise<number>;
  /**
   * Terminal outcome of delivering this turn's prompt to the agent —
   * `{ ok: true }` once the text actually went out, else the failing
   * `PasteOutcome`. NEVER rejects, and always settles exactly once.
   *
   * Distinct from `done`, which reports what the agent did with the turn:
   * this reports whether the turn's text ever reached the agent at all.
   *
   * Optional, and no driver populates it today, so callers must treat
   * undefined as "no separate delivery signal; rely on `done`".
   */
  pasteOutcome?: Promise<PasteOutcome>;
  /**
   * Fold a follow-up into the turn that is still running, instead of
   * queueing it as a new turn. Returns true only when the message was
   * actually sent to the agent; false (no side effects) when this agent
   * can't take it right now, in which case the caller queues as usual.
   * Only the fx driver sets it (fx ≥0.0.13 ACP steering, see fx-acp.ts);
   * every other agent leaves it undefined.
   */
  steer?: (line: string) => boolean;
}

/**
 * Everything `dispatchLine` needs to adopt a stray content line into a fresh
 * run — see `setContinuationRunFactory` below. `onChunk` matches
 * `ChunkHandler` exactly (the same sink shape every turn slot already uses);
 * `onAdopted` hands back a live control handle shaped exactly like
 * `SpawnedAgent` (kill / writeInput / done) so the caller can Stop or fold a
 * follow-up into the continuation run the same way it already does for a
 * normal turn.
 */
export type ContinuationHooks = {
  onChunk: ChunkHandler;
  onAdopted: (handle: SpawnedAgent) => void;
};

/**
 * Factory the orchestrator installs to adopt a "stray" line — one that
 * arrives on a session with no turn in flight and nothing queued to receive
 * it, either genuine content OR the task-notification line itself (see
 * `maybeAdoptContinuation`, called from `dispatchLine`). This is exactly
 * what happens after claude auto-resumes following a background-task
 * notification: the prior run already resolved on its own `end_turn`, so
 * without this seam the resumed conversation would silently dispatch
 * through the stale `state.lastChunk` under the already-succeeded run.
 * Returns `null` for a task the orchestrator doesn't want to (or can't)
 * open a new run for — e.g. the task row is gone or archived — in which
 * case `dispatchLine` falls back to today's `lastChunk` routing.
 *
 * Save/restore this like `claude-subagents.ts`'s `setSubagentEmitter`: a
 * test that installs a fake here and doesn't put the real one back strands
 * every later test file that dispatches a JSONL line while idle.
 *
 * The optional `trigger` says what started the turn — a task-notification,
 * a `user` line agetor didn't paste (typed in the attached terminal), or an
 * `assistant` line with no turn open — so the orchestrator's opening status
 * line (`CONTINUATION_STATUS_TEXT`) names what actually happened. Optional
 * so one-arg factories (tests, older callers) still fit; omitted means
 * `"notification"`.
 */
export type ContinuationRunFactory = (taskId: string, trigger?: ContinuationTrigger) => ContinuationHooks | null;

/**
 * Payload `fireLocalSettingChanged` hands the orchestrator when claude
 * itself resolves a `/model` or `/effort` local command (docs/plans/
 * model-effort-local-command-turns.md §10). `args` is the raw
 * `<command-args>` text off that command's own `<command-name>` line
 * (`""` for a bare `/model`/`/effort` with no argument); `stdout` is the
 * raw inner text of the matching `<local-command-stdout>` line, ANSI
 * escapes left as-is — the orchestrator's `parseClaudeLocalSetting` is
 * what strips/interprets both.
 *
 * `viaMirror` answers "did AGETOR drive this outcome?" — true iff
 * `mirrorModelViaPicker` sent the picker's session-only confirm for this task
 * within the last `MODEL_MIRROR_ATTRIBUTION_MS` (see
 * `SessionState.lastModelMirrorAt`). It is only MEANINGFUL for
 * `setting: "model"`, and only for a `Kept model as <X>` outcome — the one
 * shape that is either "the user declined agetor's own switch confirm"
 * (sync the row back) or "the user opened a bare `/model` and pressed Esc"
 * (leave the row's deliberate next-run choice alone). Computed uniformly at
 * the seam for both settings anyway, so the payload stays a plain snapshot
 * rather than a conditional one; the effort branch simply never reads it.
 */
export interface LocalSettingInfo {
  setting: "model" | "effort";
  args: string;
  stdout: string;
  viaMirror: boolean;
}

/** Outcome of delivering a turn's prompt into an agent's input. `ok: false`
 *  for `op: "load-buffer" | "paste-buffer" | "send-keys"` means that step of
 *  a terminal paste exited non-zero, so the text didn't land. `op:
 *  "modal-guard"` is different in kind: it is synthesized by a guard (never
 *  by a real paste step) when the paste, or its deferred Enter, is withheld
 *  because a live modal is still showing after the guard's grace window.
 *  Modeled as one union member per `op` (rather than a single failure member
 *  with a union-typed `op` field) so the synthesized member can be excluded
 *  and leave real narrowing behind. The `modal-guard` member alone carries
 *  `phase`, naming WHICH withhold site produced it: `"pre-paste"` (before
 *  anything was pasted), `"pre-enter"` (the re-check right before the Enter —
 *  the text already landed in the composer), or `"composer-dirty"` (a NEW
 *  paste's composer-clear check found the box still holding an earlier
 *  withheld message). Callers use `phase` to tailor what they tell the user —
 *  e.g. `"pre-enter"` and `"composer-dirty"` both mean the message is already
 *  sitting in the input box, so re-sending it would duplicate rather than
 *  deliver it. */
export type PasteOutcome =
  | { ok: true }
  | { ok: false; op: "load-buffer"; stderr: string }
  | { ok: false; op: "paste-buffer"; stderr: string }
  | { ok: false; op: "send-keys"; stderr: string }
  | { ok: false; op: "modal-guard"; phase: "pre-paste" | "pre-enter" | "composer-dirty"; stderr: string };
