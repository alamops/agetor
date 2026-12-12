import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { FxRecoveryPayload, FxUsagePayload, RunEventStream, Speed } from "../shared/types.ts";
import {
  FX_PROVIDER_STATUS_PREFIX,
  FX_RECOVERY_STATUS_PREFIX,
  FX_SESSION_TITLE_STATUS_PREFIX,
  FX_TURN_KEYS,
  FX_USAGE_STATUS_PREFIX,
  SESSION_DIED_STATUS_PREFIX,
} from "../shared/types.ts";
import { fxRecoverySummaryLine, isFxRecoveryResumable, parseFxRecoveryMeta } from "../shared/fx-recovery.ts";
import { isImagePath } from "../shared/attachments.ts";
import { SENT_FILES_TOOL_NAME } from "../shared/sent-files.ts";
import type { ChunkHandler, SpawnedAgent } from "./agent-types.ts";
import {
  createAcpHostTransport,
  createDirectAcpTransport,
  readFirstPromptMsg,
  type AcpFrozenDriver,
  type AcpHostLaunchOptions,
  type AcpHostTransport,
  type AcpLineMeta,
  type AcpLogOnlyFallback,
  type AcpTransport,
} from "./acp-host-transport.ts";
import { FxRowIds, type FxRowKind } from "./fx-events.ts";
import type { AcpAutoReply } from "./host/protocol.ts";
import { readHostState } from "./host/registry.ts";
// Type only: the module reaches the data dir, which this driver doesn't load.
import type { AcpMcpServerHttp } from "./pipeline-mcp-registration.ts";
import {
  answerFxPermission,
  registerFxPermission,
  type FxPermissionAnswer,
  type FxPermissionOption,
  type FxPermissionToolCall,
} from "./interactions.ts";

/**
 * Driver for the `fx` agent kind — Vercel Labs' fx coding agent, driven via
 * `fx acp`, an Agent Client Protocol (ACP) server speaking newline-delimited
 * JSON-RPC 2.0 over stdio (one JSON object per line each direction).
 *
 * ── Architecture ──
 *
 * `fx acp` is a stateful RPC *server* over stdio: the moment its stdin pipe or
 * parent process disappears, its session is gone. This driver talks to it over an `AcpTransport`, one process per
 * turn, driven live over the pipe:
 *
 *   - **A direct child** (the default until T60 wires the host): a plain
 *     `coreSpawn` child with piped stdio that dies with the core. Nothing
 *     here installs a process exit or signal hook; `reapLiveFxProcs()` kills
 *     the direct children and `headless.ts` calls it on shutdown.
 *   - **An agent host** (`spawnFxOnHost`, `reattachFxOnHost`): a detached
 *     process owns `fx acp` and a durable log of everything it said and was
 *     told. The log is the truth: this driver is rebuilt after a core restart
 *     and replays the log from record 1 through the SAME code (§3.1 of
 *     docs/plans/agent-host-claude-sdk.md), so what it saves and what it
 *     decides come from the log alone. Row ids are `<kind>:<run>:<record seq>:<index>`
 *     (`fx-events.ts`), never a counter shared by the process, so a replay saves
 *     the same rows (`INSERT OR IGNORE`). The pipeline step token is redacted by
 *     the host before it writes a line and minted again on attach.
 *   - `--log-file` is fx's OWN debug log; this driver only ensures its parent
 *     directory exists.
 *
 * ── Settlement invariant for carded (ask/auto) permission requests ──
 *
 * Exactly one reply is ever written for a given request id — `respondRpc` (or
 * its `respondCancelled` wrapper) never fires twice for the same id. For a
 * carded request, the awaiting `respondPermissionRequest` call is the sole
 * writer, once `registerFxPermission`'s `answer` promise resolves.
 * `cancelFxTurn`'s drain loop and `settleFx`'s card sweep never call
 * `respondRpc` for a carded id — only `answerFxPermission(cardId, {cancelled:
 * true})`, which *unblocks* that awaiting call rather than racing it. The
 * awaiting call is guarded twice after its `await`: if `state.resolved` is
 * already true it skips replying entirely (the stdin pipe may be
 * closing/closed); if `state.cancelRequested` is true a `selected` answer is
 * downgraded to `cancelled` (ACP's cancellation contract). `answerFxPermission`
 * returns `false` on an already-resolved id, so a card answered at the exact
 * moment Stop tears it down degrades to a no-op on whichever side loses the
 * race. The zero-options (uncarded) branch keeps the same invariant by
 * ordering rather than by construction: it `emit`s its "no options" status
 * line BEFORE calling `respondCancelled`, so if `emit` throws (e.g. `onChunk`
 * → `appendEvent` hitting a FK error against a since-deleted run) the
 * in-branch reply never fires and `handleServerRequest`'s catch-all fallback
 * writes the sole reply instead.
 *
 * ── Protocol index (verified against fx v0.0.4, v0.0.6, v0.0.7, v0.0.8,
 *    v0.0.9, v0.0.10, v0.0.14 and v0.0.15 — 0.0.15 facts dated 2026-10-28,
 *    see the 0.0.15 facts block at the end of this header; 0.0.14 facts dated 2026-10-22: release
 *    notes, a source diff v0.0.10…v0.0.14 of `src/acp/*`, and ACP probes of
 *    the 0.0.14 release binary in an isolated HOME (see the 0.0.11–0.0.14
 *    facts block at the end of this header); 0.0.9/0.0.10 facts dated
 *    2026-09-14: binary probes of the v0.0.9 (`build_revision e26e97ec4040`)
 *    and v0.0.10 (`1210c2756ea8`) releases, a full source-tarball diff
 *    v0.0.8…v0.0.10, and the same ACP probe re-run against the installed
 *    0.0.8 binary to separate real 0.0.9/0.0.10 deltas from pre-existing
 *    0.0.8 behavior; 0.0.8 facts dated 2026-09-08 per the same three-way
 *    method run then — + ACP's canonical schema.json) ──
 *
 *   - `initialize`                  SPIKE-VERIFIED             handshake; unauth fails here (see describeHandshakeFailure); advertises `clientCapabilities.session.notices` (0.0.14 — see mapFxUpdate's `notice` case)
 *   - `session/new`                 SPIKE-VERIFIED             → {sessionId, modes?, configOptions?}; carries `_meta.fx.profileMcpServers` when the harness toggle is on (0.0.13+); configOptions gains `effort` (0.0.9+) and `fast`/`ultrafast` (0.0.13/0.0.14) entries, all model-dependent — see applyFxEffort/applyFxSpeed
 *   - `session/resume`/`load`       SCHEMA-DERIVED             resume falls back to load on -32601/-32602/-32600 alike (see runFxTurn); both replay a paused checkpoint's history structurally as of 0.0.9 — see the 0.0.9/0.0.10 facts block below; same `_meta` as session/new
 *   - `session/prompt`              SPIKE-VERIFIED shape       sole completion signal, no timeout (see runFxTurn); result gains a `usage` object as of 0.0.8
 *   - `session/update`              SPIKE-VERIFIED envelope    variant → chunk mapping (see mapFxUpdate); text deltas folded per message and (0.0.8+) per messageId (see FxTextCoalescer); dropped wholesale while `state.replaying` except `session_info_update` (0.0.9+ — see handleServerNotification)
 *   - `session/request_permission`  LIVE-VERIFIED 0.0.8 (ask mode)  card flow  (see respondPermissionRequest)
 *   - `session/cancel`              SCHEMA-DERIVED             notification, no reply expected (see cancelFxTurn); 0.0.8 spike confirms it now actually interrupts in-flight work
 *   - `session/set_config_option`   SPIKE-VERIFIED (0.0.10)    `{configId:"effort"|"fast"|"ultrafast", value}` — sets the active session's reasoning effort / speed lane (see applyFxEffort, applyFxSpeed); silent no-op on 0.0.8
 *   - `session/set_mode`            NEVER SENT                 on 0.0.14 it writes the user's `~/.fx/settings.json` profile — see the 0.0.11–0.0.14 facts block
 *   - death                         —                          unexpected exit before settlement (see the `exited` watcher)
 *
 * ── Facts verified against fx 0.0.5 through 0.0.10 (spike + release notes +
 *    Zig source diff; 0.0.5-0.0.7 facts dated 2026-08-31/09-01, 0.0.8 facts
 *    dated 2026-09-08, re-verified unchanged at 0.0.9/0.0.10 on 2026-09-14 —
 *    every fact below is confirmed by the full source diff v0.0.8…v0.0.10,
 *    which touches `src/acp/*` only for the effort/replay/title deltas
 *    covered in the 0.0.9/0.0.10 facts block that follows this one — per the
 *    three-way verification named above) ──
 *
 *   - **No sandbox since 0.0.5** — fx retired its command sandbox; approved
 *     tool calls run as ordinary host subprocesses. Agetor's permission mode
 *     (`FX_PERMISSION_MODE` + this driver's `session/request_permission`
 *     policy, see `respondPermissionRequest`) is the ONLY gate fx has left —
 *     there is no `sandbox_denied` outcome to parse and never was one here.
 *     Still true at 0.0.8, and again at 0.0.10 (0.0.7 even added an fx-side
 *     test asserting legacy `sandbox` settings keys stay inert); 0.0.8's
 *     tool inventory changed (see below) but the no-sandbox /
 *     permission-mode-is-the-only-gate model did not — the v0.0.8…v0.0.10
 *     source diff touches no sandbox-related code at all.
 *   - **Credential re-checks on `session/prompt` AND `session/resume`
 *     (0.0.5+; re-check paths unchanged through 0.0.10 — `jsonrpc.zig` is
 *     byte-identical 0.0.6→0.0.7→0.0.8, and the 0.0.9→0.0.10 `src/acp/*`
 *     diff is a 4-line credential-refresh cache tweak unrelated to these
 *     codepaths; `server.zig` gained the new active-session gate in 0.0.8,
 *     see below, but the credential-recheck codepaths within it are
 *     unchanged)** — an unauthenticated/
 *     deauthorized binary no longer fails only at `initialize`; either call
 *     can return `-32600` mid-session with the same "fx needs access to
 *     Vercel AI Gateway…" text or a provider-specific variant (e.g. "fx
 *     needs a Codex subscription login for this model. Run fx login
 *     codex."), byte-identical through 0.0.10 (0.0.7 recased these from "Fx"
 *     to lowercase "fx" — cosmetic only). `-32600` is JSON-RPC's generic
 *     "Invalid Request" code, not an auth-specific one — fx merely reuses it
 *     for credential failures — so `session/resume`'s `-32600` is treated
 *     exactly like its `-32601`/`-32602` siblings in `runFxTurn`: it falls
 *     through to the `session/load` fallback rather than failing the turn
 *     immediately. If `session/load` in turn also answers `-32600`, that's
 *     authoritative either way it reads: the same credential gate, hit again
 *     (load can't do any better than resume did), or a non-auth "Invalid
 *     Request" (e.g. fx rejecting resume as unsupported) for which
 *     `session/load` is precisely the graceful path — so that catch surfaces
 *     fx's message verbatim via `RpcError.rawMessage`, with no `fx acp:
 *     failed to resume session…` wrapper. `session/prompt`'s `-32600` catch
 *     is unaffected by any of this — mid-turn there's nothing to fall back
 *     to, so it still fails the turn immediately, also surfacing fx's
 *     message verbatim via `rawMessage`. **Invalid vs. missing credential
 *     are different failures** (true on 0.0.7 through 0.0.10, spike-confirmed): a
 *     *missing* credential still fails at `initialize` with `-32600` as
 *     above, but an *invalid* (present but wrong) one does not —
 *     `session/new` succeeds and `session/prompt` instead resolves normally
 *     with `stopReason: "refused"`, delivering the reason (e.g.
 *     "AI_GATEWAY_API_KEY authentication failed · HTTP 401") as ordinary
 *     `agent_message_chunk` assistant prose rather than an RPC error — see
 *     the stopReason switch in `runFxTurn`, which surfaces `refused` on the
 *     shared "fx turn ended: …" status line same as any other non-`end_turn`
 *     stop.
 *   - **`configOptions` on `session/new`/`session/resume`/`session/load`
 *     results (0.0.5+, additive)** — a `{id, name, category, type,
 *     currentValue, options}[]` array; an entry with `id: "provider"` names
 *     the active auth provider (`"gateway"` | `"codex"` | `"grok"`). This
 *     driver emits its `currentValue` once per turn as a
 *     `FX_PROVIDER_STATUS_PREFIX` status chunk (see `maybeEmitProvider` in
 *     `runFxTurn`) — RunPanel renders it as a small provider chip. Absence
 *     (0.0.4 binaries, or a response that omits the array) is tolerated
 *     silently; no chip that turn. `src/acp/server.zig` is byte-identical
 *     0.0.6→0.0.7, and 0.0.8 through 0.0.10 keep the same three provider
 *     values (spike-confirmed at each). **A fourth entry, `id: "effort"`, is
 *     additive as of 0.0.9 — see the 0.0.9/0.0.10 facts block below and
 *     `parseFxEffortOption`/`applyFxEffort`.** **`provider`, `model` AND
 *     `mode` entries are ALL real wire entries, confirmed on 0.0.7 through
 *     0.0.10 alike** — an earlier
 *     dossier claimed the mode/model entries were TUI-only strings a
 *     `strings` scan happened to pick up; that was wrong — that probe never
 *     got past an unauthenticated `initialize` far enough to see a real
 *     `session/new` result. `session/new` also returns a `modes` block; on
 *     0.0.5–0.0.10 its `currentModeId` (and the `mode` configOptions
 *     entry's `currentValue`) read `ask` regardless of `FX_PERMISSION_MODE`
 *     — a display default only, the EFFECTIVE mode being copied from
 *     startup config (`FX_PERMISSION_MODE`). Since 0.0.14 it reports the
 *     real mode (see the 0.0.11–0.0.14 facts block, which also explains
 *     why this driver no longer sends `session/set_mode` at all).
 *   - **Eight `session/update` kinds are emitted as of 0.0.8** — up from six
 *     at 0.0.4/0.0.6/0.0.7 (`agent_message_chunk`, `user_message_chunk`,
 *     `tool_call`, `tool_call_update`, `available_commands_update`,
 *     `session_info_update`). 0.0.8 turns on the remaining two:
 *     **`agent_thought_chunk`** (reasoning deltas, `prompt.zig
 *     pushReasoningDelta`) and **`usage_update`** (once per completed turn,
 *     emitted right before the `session/prompt` response resolves, ONLY when
 *     the model's context window is known — `sessions.zig
 *     sendActiveSessionUsageUpdate`). Both were previously documented
 *     DORMANT (ACP-spec-correct `mapFxUpdate` branches fx never actually
 *     sent) and are now live; the mapping itself is unchanged, it's just no
 *     longer dormant. `plan` and `current_mode_update` still have no fx
 *     writer at 0.0.10 (re-grepped the v0.0.10 tree) — their `mapFxUpdate`
 *     branches (the former feeds the TODO tracker) stay dormant.
 *   - **`session/prompt`'s result gains a `usage` object (0.0.8)** —
 *     `{inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
 *     reasoningTokens}`, each key present only when known (`{}` observed on
 *     a `refused` turn). `runFxTurn` reads it once the RPC resolves (before
 *     the stopReason switch) and — keeping only the finite-number fields —
 *     emits it as the `turn` half of the existing `FX_USAGE_STATUS_PREFIX`
 *     sentinel (`FxUsagePayload`, `src/shared/types.ts`); the `used`/`size`/
 *     `cost?` half still comes from the `usage_update` notification above
 *     (`cost` is gone from the wire on 0.0.14 — `writeUsageUpdate(used,
 *     size)` — but stays optional here for older binaries).
 *     RunPanel shallow-merges every `fx-usage: ` sentinel it sees per run
 *     (see `src/mainview/lib/fx-usage.ts`), so the two halves can arrive as
 *     separate chunks in either order.
 *   - **`agent_message_chunk`/`user_message_chunk` carry a `messageId`
 *     (0.0.8)**, stable across one logical message and regenerated only at
 *     message-kind boundaries (`prompt.zig:171-183`) — `agent_thought_chunk`
 *     carries none observed today; tolerated as absent. `mapFxUpdate` reads
 *     it onto the mapped `assistant`/`thinking` chunk's `FxChunk.messageId`,
 *     and `FxTextCoalescer.push` treats a `messageId` change (when BOTH the
 *     buffered and incoming chunk carry a string id and they differ) as an
 *     additional flush boundary alongside the existing stream-kind switch —
 *     this is what lets two back-to-back same-stream messages split
 *     correctly instead of merging into one bubble, which the old
 *     stream-only heuristic couldn't do. Falls back to today's stream-only
 *     behavior whenever either side lacks an id (i.e. against 0.0.7 and
 *     earlier). `emit`/`deliver` never forward `messageId` to `onChunk` —
 *     `ChunkHandler`'s contract stays `(stream, data, lineUuid?)`.
 *   - **`tool_call` carries the real tool `name` plus inline `rawInput` on
 *     the initial update (0.0.8, `types.zig writeToolCall` signature
 *     change)** — `toolCallName` now prefers `update.name` when it's a
 *     non-empty string over the old `title (kind)` synthesis (still the
 *     fallback for a payload that omits `name`, i.e. 0.0.7 and earlier); the
 *     `tool_use` chunk's JSON payload gains an optional `title` field (fx's
 *     human-facing title, carried alongside the id-shaped `name` only when
 *     it differs from it) — RunPanel renders it muted after the tool name.
 *     Event dedup keys (`fx:tool:<id>:use`) are unchanged.
 *   - **`session_info_update` gained a `{title, updatedAt}` shape (0.0.8)**,
 *     fired at lifecycle points and after every turn — `mapFxUpdate` now has
 *     a dedicated branch for it (previously silently ignored, see the
 *     default case below): a non-empty `title`, normalized (whitespace
 *     collapsed and trimmed) and bounded at `FX_SESSION_TITLE_MAX_LEN` chars
 *     — fx session titles are model-generated text with no length guarantee
 *     — that isn't fx's "Untitled session" placeholder and differs from the
 *     last (normalized) title emitted this turn becomes one
 *     `FX_SESSION_TITLE_STATUS_PREFIX` status chunk (`fx-title: <title>`);
 *     RunPanel renders the latest one as a muted chip beside the provider
 *     chip. A `session_info_update` that carries no `title` field at all (an
 *     update whose only payload is `_meta.fx.modelResponseRecovery` — see
 *     the recovery-channel fact below — or any other titleless update) and
 *     a title that normalizes to empty both contribute nothing to THIS
 *     title logic specifically, though the same update may still have
 *     emitted a recovery chunk from the other, independent half of this
 *     branch.
 *   - **`session_info_update`'s `_meta.fx.modelResponseRecovery` retry
 *     -progress channel is LIVE, not legacy** — it ships alongside (not
 *     instead of) the `{title, updatedAt}` shape above, has been on the wire
 *     since fx 0.0.7, and is still live and unchanged through 0.0.10 (an earlier
 *     version of this file mislabeled it "the legacy pre-0.0.8 shape"; that
 *     was wrong — it's simply the OTHER thing this one update kind can
 *     carry, checked independently of `title` in `mapFxUpdate`'s
 *     `session_info_update` case). Per Gateway-retry attempt (twice — with
 *     and without `delaySeconds`) fx sends `{sessionUpdate:
 *     "session_info_update", _meta:{fx:{modelResponseRecovery:{state:
 *     "active", kind, cause, action, attempt, attemptLimit, delaySeconds?,
 *     durable, message}}}}`; a terminal `state:"paused"` once fx exhausts
 *     its retry budget (`requiredAction:"continue_later"` is the only
 *     variant Resume acts on — and since 0.0.11 transient failures no
 *     longer pause at all, see the 0.0.11–0.0.14 facts block); a terminal
 *     `state:"failed"` (0.0.14) for any other terminal provider error;
 *     `state:"recovered"` when a retry succeeds;
 *     and `modelResponseRecovery:null` when fx drops the checkpoint. This
 *     driver maps it via `src/shared/fx-recovery.ts`'s `parseFxRecoveryMeta`
 *     to the `FX_RECOVERY_STATUS_PREFIX` sentinel (`src/shared/types.ts`),
 *     deduped against the last PLAIN payload emitted this turn (the dedupe
 *     key never includes the `replayed` marker described below, so a live
 *     payload byte-identical to a replayed one still dedupes/resets the same
 *     way), plus a persisted, terminal-transition-only plain status line for
 *     `paused`/`failed`/`recovered` (whenever `fxRecoverySummaryLine`
 *     returns one) — RunPanel derives a
 *     live progress notice and a Resume affordance from the sentinel stream,
 *     and the plain lines are what `agetor logs`/the TUI/the transcript show
 *     after the fact. **While replaying** (see the `session/resume` bullet
 *     below), the EMITTED sentinel body additionally carries `replayed:
 *     true` (never `replayed: false` — the field is simply absent on a live
 *     sentinel) so downstream progress renderers can distinguish replayed
 *     history from a fresh update.
 *   - **`session/resume` REPLAYS session history — including a `paused`
 *     recovery update — onto the NEW run, before the resume response
 *     itself resolves.** `runFxTurn` flags `state.replaying` for exactly
 *     that window (see `FxSessionState.replaying`'s doc). **As of 0.0.9**
 *     (see the 0.0.9/0.0.10 facts block below for the wire-level detail),
 *     that replay is no longer a single text blob — it's the SAME
 *     structured `tool_call`/`tool_call_update`/`agent_message_chunk`
 *     sequence `sendExecutionHistory` uses for `session/load`'s full-history
 *     replay — so `handleServerNotification` now drops every replayed
 *     content update wholesale (`state.replaying` true and
 *     `update.sessionUpdate !== "session_info_update"`) instead of letting
 *     it reach `dispatchSessionUpdate`/`mapFxUpdate` at all: the run's own
 *     persisted events already cover that history, same rationale as the
 *     `session/load` fallback's `state.suppressUpdates` discard just below.
 *     `session_info_update` is the one kind still let through — the recovery
 *     sentinel above still emits during replay (so this run's own live state
 *     stays correct, and now carries the `replayed: true` marker), but the
 *     terminal summary line does not — it already reached the transcript on
 *     the run where the pause/recovery genuinely happened, and re-firing it
 *     on every resume would spam a stale explanation into each follow-up.
 *     (On 0.0.8, before this driver dropped replayed content, the same
 *     window instead re-emitted fx's one-shot text blob as a stray assistant
 *     bubble on the resume run — pre-existing, just less visible than the
 *     0.0.9+ structured replay would have been had this driver not started
 *     dropping it.) **The instant `state.replaying` flips back to `false`
 *     (both the success and the error/fallback exit of the `session/resume`
 *     call), `state.lastRecoveryJson` is reset to `undefined`** — without
 *     this, a live update arriving right after the replay window that
 *     happens to be byte-identical to the last replayed payload (e.g. a
 *     `continueRecovery` turn that immediately re-pauses at the same
 *     attempt/message) would be silently deduped against the replay and
 *     never reach the user at all: no sentinel, no summary line, no
 *     `state.lastRecovery` set for the `refused` enrichment below. A
 *     replayed `paused` update specifically also sets `state.replayedPaused`
 *     — read once `session/prompt` has actually RESOLVED (see below), not
 *     before it's sent. The coalescer never sees a replayed
 *     `agent_message_chunk`/`agent_thought_chunk` at all now (they're
 *     dropped upstream in `handleServerNotification`), so there's nothing
 *     buffered to flush when the replay window closes — no separate flush
 *     call is needed here.
 *   - **`continueRecovery` (fx ≥0.0.8) resumes a paused response without
 *     re-sending the prompt** — `FxLaunchOptions.continueRecovery: true`
 *     (requires `resumeSessionId`; checked in `runFxTurn` before any RPC
 *     traffic) sends `session/prompt` with an EMPTY `prompt: []` array plus
 *     `_meta:{fx:{continueRecovery:true}}` instead of new prompt text — fx
 *     rejects a continue call that also carries prompt content. A second
 *     continue against an already-consumed checkpoint, or a session that
 *     never supported durable recovery, answers `-32602` with fx's own
 *     user-actionable text ("No paused model response to continue", "This
 *     session does not support durable recovery", "Recovery continuation
 *     cannot include a new prompt") — surfaced verbatim via `RpcError
 *     .rawMessage`, the same treatment `-32600` credential failures get.
 *     A `refused` stop whose LIVE (non-replayed) recovery state is a
 *     Resume-actionable `paused` checkpoint (`fxRefusedStatusLine`, which
 *     defers to the shared `isFxRecoveryResumable` predicate — the SAME one
 *     every Resume affordance gates on, not a bespoke `state === "paused"`
 *     check) gets its status line enriched with the attempt count and
 *     "resumable" — see the stopReason switch in `runFxTurn`.
 *   - **A NORMAL (non-`continueRecovery`) prompt on a session whose replay
 *     carried a `paused` checkpoint emits the `{state:"cleared"}` sentinel
 *     only AFTER `session/prompt` RESOLVES with a result (any stopReason),
 *     right before the stopReason switch — never before the prompt is
 *     sent.** This used to fire pre-send, on the theory that fx consumes the
 *     checkpoint the instant an ordinary prompt runs regardless of how the
 *     turn ends (still true) — but pre-send emission meant a transport
 *     -level failure of the `session/prompt` RPC itself (`-32600`, a
 *     timeout, the process dying) left the transcript's last recovery
 *     sentinel reading `cleared` while the checkpoint actually SURVIVES in
 *     fx (the prompt never ran), so every Resume affordance vanished for a
 *     still-resumable pause. Now: every RpcError/timeout/death path on
 *     `session/prompt` `return`s before reaching this point, so those paths
 *     correctly emit nothing and leave `state.replayedPaused` untouched for
 *     a future retry to still see.
 *   - **`tool_call_update`'s held/denied error content is an ACP
 *     `ToolCallContent[]` array on real fx — never `rawOutput`.**
 *     Source-verified against fx 0.0.8's `src/acp/types.zig
 *     writeToolCallUpdate`: a `tool_call_update` carries only `toolCallId`,
 *     `status`, `content:[{"type":"content","content":{"type":"text","text":
 *     "<held JSON string>"}}]`, and an optional `command_result` — there is
 *     no `rawOutput` field on this update kind at all, ever. The held/denied
 *     text itself is `{"error":{"type":"tool_review_held"|
 *     "tool_permission_denied","reason":"review_unavailable", …}}` (see the
 *     `tool_call_update` case's "Held-tool guidance" comment). `toolResultContent`
 *     (which builds the REAL `tool_result` chunk's `content` field and is
 *     unaffected by this) used to hand `fxToolReviewError` the whole content
 *     ARRAY, which it rejected outright — so this guidance never fired
 *     against real fx traffic. `fxToolReviewError` now walks the
 *     `ToolCallContent[]` shape (via `acpTextContentValue`, which also
 *     tolerates a bare `{type:"text",text}` block with no wrapper),
 *     `JSON.parse`s each item's text, and returns the first parsed
 *     `{error:{...}}` match — while still accepting a plain string or an
 *     already-parsed object for robustness (pre-existing shapes, never
 *     actually seen on the wire, but harmless to keep).
 *   - **Session ids are 12-char base64url as of 0.0.8** (`session_layout.zig`,
 *     down from 0.0.7's 50 characters) — 0.0.7's longer ids still validate
 *     and resume against a 0.0.8 binary, so a persisted `runs.fx_session_id`
 *     survives the machine upgrade with no migration.
 *   - **New security gate: the target session must be the process's active
 *     one (0.0.8, unchanged through 0.0.10)** — `session/prompt`/`cancel`/
 *     `set_mode`/`set_config_option` all reject a `sessionId` that isn't the
 *     process's current session (`server.zig decideSessionTarget`). Agetor
 *     spawns exactly one `fx acp` child per turn, holding exactly one
 *     session, so this always resolves `.exact` — nothing for this driver to
 *     change.
 *   - **`initialize` leniency (0.0.8, unchanged through 0.0.10)** —
 *     `protocolVersion: 999` (a value fx doesn't recognize but well-typed as
 *     a number) is accepted rather than rejected; this driver keeps sending
 *     the number `1` regardless, so nothing here changes driver behavior
 *     (see the inline comment on the `initialize` call in `runFxTurn`).
 *     **A *stringified* `protocolVersion` is rejected**, re-verified today
 *     (2026-09-14) on both 0.0.10 and 0.0.8:
 *     `{"protocolVersion":"1", …}` → `-32602 "Invalid initialize params"` on
 *     each (`scratchpad/spikes/fx-0010-probe/acp-0.0.10-pv-str1-out.txt`,
 *     `acp-0.0.8-pv-str1-out.txt`) — the driver has always sent the number,
 *     so nothing changes here either; this just restores the fact after an
 *     earlier pass wrongly dropped it as "never spike-verified".
 *     `promptCapabilities.image` in the `initialize` result is now
 *     `true` (was previously unset/false) — agetor's composer sends text +
 *     file references only, never an image content block, so this is inert
 *     for us too.
 *   - **Tool inventory changed (0.0.8)** — `memory`, `terminal`,
 *     `skill_search`, and `mcp_search_tools` were removed; `shell` (three
 *     actions: run/interact/stop), `capability_search`, and `subagent` (two
 *     actions: run/message) are the new/renamed set. This driver renders
 *     every `tool_call` generically regardless of tool identity (see
 *     `toolCallName`/`toolCallInput`), so the inventory change needs no
 *     driver code — noted here purely so a stale tool name in a transcript
 *     or test fixture isn't mistaken for a bug.
 *   - **`session/cancel` now actually stops the work (0.0.8, unchanged
 *     through 0.0.10)** — previously schema-derived and unverified whether fx
 *     honored it; the 0.0.8 spike confirms a cancelled turn's in-flight tool
 *     work stops rather than running to completion in the background. No
 *     driver change — this driver already treats `session/cancel` as
 *     fire-and-forget and races `session/prompt`'s own resolution (see
 *     `cancelFxTurn`).
 *   - **fx's wire `stopReason` strings never matched the ACP-canonical names
 *     this driver used to switch on (pre-existing bug, true on 0.0.7 through
 *     0.0.10 alike)** — fx's actual values are `end_turn`,
 *     `max_output_tokens`, `max_model_turns`, `refused`, `cancelled`
 *     (`types.zig StopReason`, byte-identical every version checked); the driver's
 *     switch named `max_tokens`/`max_turn_requests`/`refusal` instead, so
 *     every such turn fell into the generic "unexpected stopReason" branch
 *     (still correctly `settleFx(state, 1)`, so no run was ever
 *     mis-recorded — only the status line's reason text was wrong). The
 *     switch in `runFxTurn` now accepts BOTH vocabularies — fx's real wire
 *     strings and the ACP-canonical names, the latter kept for forward
 *     compatibility.
 *   - **`FX_PERMISSION_MODE` still accepts exactly `yolo`/`auto`/`ask`
 *     (0.0.8, unchanged through 0.0.14 — where `yolo` reports as the
 *     `full-access` mode id)** — `--full-access`/`/permissions
 *     full-access` is 0.0.8's UI/CLI wording for the same `.yolo` enum value
 *     (`config_runtime.zig parsePermissionMode`; fx's own README: "saved
 *     settings and JSON output retain `yolo`"); this driver keeps sending
 *     the env var value `yolo` (see `AGENT_OPTIONS.fx.modes` in
 *     `src/shared/types.ts` for the picker-facing "Full access" relabel —
 *     the stored id is unchanged). An invalid/unknown `FX_PERMISSION_MODE`
 *     value still silently falls back to fx's own `auto` — unchanged through
 *     0.0.10.
 *   - **`agent_message_chunk` carries raw Markdown, not rendered text
 *     (0.0.7+, unchanged through 0.0.10)** — 0.0.6 streamed ANSI-stripped,
 *     already-rendered text and discarded the markdown source; 0.0.7 flips
 *     that (`src/acp/prompt.zig`): the chunk now carries the raw Markdown
 *     source instead, and a resumed response no longer repeats text already
 *     delivered. Neither needs a driver change here — chunks were already
 *     forwarded verbatim and rendered as markdown downstream by the webview.
 *   - **Per-launch HTTP MCP server (0.0.15, V11).** A pipeline step's launch
 *     passes `FxLaunchOptions.mcpServers` on `session/new`, `session/resume`
 *     AND `session/load`, only when `initialize` answered
 *     `agentCapabilities.mcpCapabilities.http === true`; without it the turn
 *     says so and sends none. fx connects at the first `session/prompt`, and
 *     yolo approves its calls by itself. The entry carries a bearer token, so
 *     everything the driver emits for that launch has it redacted
 *     (docs/plans/pipeline-subagents-v2-spike/results/VERDICTS.md).
 *   - **Project `.mcp.json` merges into ACP sessions (0.0.7+, unchanged
 *     through 0.0.10 — `mcp_servers.zig` is a 0-diff v0.0.8…v0.0.10)** —
 *     `session/new` AND `session/resume` merge the workspace's
 *     project-level `.mcp.json` MCP servers into the session (trust-gated by
 *     fx's own approval flow / `allow_acp_mcp`). This driver passes
 *     `mcpServers: []` on every `session/new`/`session/load` call below unless
 *     the launch carries its own (see above), but a task `workdir` that itself
 *     carries a `.mcp.json` can still introduce MCP tools into the session via
 *     that merge. The user's PROFILE MCP
 *     servers are a separate, opt-in source since 0.0.13 (see the
 *     0.0.11–0.0.14 facts block). MCP `tool_call`s are labelled
 *     `server · tool` from 0.0.14's `_meta.fx.toolCall.mcp`.
 *   - **`agent_message_chunk` is a token-level delta stream** — fx is the
 *     only agetor driver that streams sub-message deltas (claude's JSONL,
 *     codex's `item.completed`, gemini's `message` and cursor's `assistant`
 *     are all message-level). A live run against 0.0.7 (2026-09-01)
 *     delivered a ~400-char answer as 102 chunks ("This project", " is
 *     **Aget", "or** — a", …), and forwarding each as its own `assistant`
 *     event rendered one bubble per delta. `FxTextCoalescer` (which every
 *     `emit` routes through) buffers consecutive `assistant`/`thinking`
 *     deltas and delivers them as ONE event carrying the first delta's
 *     line_uuid, flushed by the next non-text chunk (a tool call, a status
 *     line), by a `messageId` change (0.0.8+, see above), by an inbound
 *     `session/request_permission` (`respondPermissionRequest`), and at
 *     settlement (`settleFx`).
 *   - **fx's `[context] …` diagnostics ride `agent_message_chunk`
 *     (unchanged through 0.0.10)** — ACP has no diagnostic channel, so 0.0.7's
 *     context-budget warnings (`[context] skill description "x" truncated:
 *     observed=… effective=1024 bytes …; override with --context-limit
 *     skill_description_bytes=BYTES|off`, plus the project-instructions /
 *     skill-catalog / MCP siblings a binary `strings` scan shows) arrive as
 *     the turn's first "message" chunk: one chunk, one `[context] ` line per
 *     warning. `mapFxUpdate` demotes a chunk made only of such lines to one
 *     `status` line each (`isFxContextDiagnostic`) instead of assistant
 *     prose. The override is a *global* `fx [--context-limit …] <command>`
 *     flag — `fx acp --context-limit …` is rejected by the subcommand's own
 *     usage check — so `AGETOR_FX_ARGS`, which lands after `acp`, cannot
 *     carry it today. On 0.0.14 a client that advertises
 *     `session.notices` gets these as structured `notice` updates instead
 *     (see the 0.0.11–0.0.14 facts block); the `[context]` heuristic stays
 *     as the fallback for ≤0.0.13.
 *
 * ── Facts new in fx 0.0.9, retained unchanged in 0.0.10 (binary probes of
 *    v0.0.9 `build_revision e26e97ec4040` and v0.0.10 `1210c2756ea8`, a full
 *    source-tarball diff v0.0.8…v0.0.10, and the same ACP probe re-run
 *    against the installed 0.0.8 binary — all dated 2026-09-14; the
 *    0.0.9→0.0.10 diff of `src/acp/*` itself is a 4-line credential-refresh
 *    cache tweak, so every 0.0.9 fact below still holds verbatim at 0.0.10) ──
 *
 *   - **Reasoning effort rides `configOptions` (0.0.9+)** —
 *     `session/new`/`session/resume`/`session/load` results gain a FOURTH
 *     `configOptions` entry, after `provider`/`model`/`mode`:
 *     `{"id":"effort","name":"Reasoning Effort","description":"Controls how
 *     much the model thinks before responding","category":"thought_level",
 *     "type":"select","currentValue":<label>,"options":[{"value":"auto",
 *     "name":"default"},{"value":<v>,"name":<v>},…]}` — present ONLY when
 *     the active model advertises efforts (`sessions.zig
 *     effortConfigState`, sourced from the Gateway catalog's per-model
 *     `reasoning_options[{type:"effort", values}]`). Live-probed across all
 *     28 then-curated fx models (spike `fx-0010-efforts`; spacexai/grok-4.7,
 *     anthropic/claude-opus-5.5, openai/gpt-6-sol, openai/gpt-6-luna,
 *     anthropic/claude-sonnet-5.5, openai/gpt-6.1-sol,
 *     anthropic/claude-haiku-5.5 (curated since 2026-10-07),
 *     google/gemini-4-argon (curated since 2026-10-14) and the nine ids
 *     curated 2026-10-26 (openai/gpt-6.1-terra, minimax/minimax-m3.1-flash,
 *     meta/muse-spark-open, inception/mercury-3, moonshotai/kimi-k3.1-pro,
 *     deepseek/deepseek-v4.1-flash-1017, meta/muse-wonder-1.0,
 *     mistral/mistral-large-4, reflection/beam) and
 *     anthropic/claude-fable-5.2 (curated 2026-11-09) postdate it): 16
 *     advertise efforts, 12 advertise none. Example: `zai/glm-5.3-
 *     flash` → `auto, low, high, max`. **`session/set_config_option
 *     {sessionId, configId:"effort", value}` sets it** (`server.zig:2222-
 *     2247`, see `applyFxEffort` below; `ReasoningEffort.parse` in
 *     `src/core/shared/types.zig` accepts any ≤64-byte alphanumeric/`-_.`
 *     name, so "unrecognized" and "not listed for this model" are the SAME
 *     error path, live-verified: `configId:"effort", value:"bogus-value"`
 *     against `zai/glm-5.3-flash` answered `-32602 "Reasoning effort is not
 *     available for the active model"`, not "Invalid reasoning effort" —
 *     `scratchpad/spikes/fx-0010-probe/acp-0.0.10-effort2-out.txt:9`).
 *     `auto`/`adaptive`/`default` all parse to fx's own default; a value the
 *     active model doesn't list — INCLUDING any unrecognized-but-well-formed
 *     id — → `-32602 "Reasoning effort is not available for the active
 *     model"`; a value fx's parser rejects outright (empty, over 64 bytes, or
 *     containing a character outside alphanumeric/`-_.`) → `-32602 "Invalid
 *     reasoning effort"`; no option at all on the active model → `-32602
 *     "Reasoning effort is unavailable for the active model"`. The set
 *     PERSISTS on the session (`commitActiveSessionEffort` → a
 *     `preferences_changed` session event → `session_log.zig`'s projection,
 *     re-emitted by `writeLoadSessionResponse`'s `configOptions`,
 *     source-derived AND live-verified 2026-09-14 on the upgraded 0.0.10
 *     with a real `fx login` (`deepseek/deepseek-v4-flash`): turn 1 set
 *     `effort=high` (its own response echoed `currentValue:"high"`, and fx's
 *     log shows `provider_options … effort=high reasoning=selected` on the
 *     Gateway request); a fresh process's `session/resume` of that session
 *     then reported the `effort` option with `currentValue:"high"` — the
 *     round trip holds, so `applyFxEffort`'s "silent when `currentValue`
 *     already matches" shortcut skips exactly one redundant RPC per
 *     follow-up turn). **On a 0.0.8 binary the same call is a
 *     silent no-op** — no error, but `currentValue` never changes, because
 *     0.0.8 never advertises the `effort` configOptions entry at all (this
 *     driver's `parseFxEffortOption` returns `null` for such a result, which
 *     `applyFxEffort` treats as "option absent", not as an error).
 *   - **`session/resume` AND `session/load` both replay a paused
 *     checkpoint's execution history as STRUCTURED `tool_call`/
 *     `tool_call_update` frames, not a text blob (0.0.9+)** —
 *     `sendExecutionHistory` (`sessions.zig:1300-1450`) now emits a real
 *     `tool_call` (status `pending`) followed by a `tool_call_update`
 *     (`completed`/`failed`, with content) per historical call, interleaved
 *     with `agent_message_chunk` assistant text carrying fresh `messageId`s
 *     — where 0.0.8 sent one undifferentiated text dump. `session/load`'s
 *     replay (`sendActiveHistoryUpdates`) was already discarded wholesale
 *     here via `state.suppressUpdates`, so 0.0.9's structural change to it
 *     needed no driver change. `session/resume`'s replay
 *     (`sendPendingRecoveryUpdate`, `sessions.zig:803-830`) is different: it
 *     replays the paused turn's user text, its tool calls, its partial
 *     assistant text, then the `paused` recovery update — ALL before the
 *     `session/resume` RPC response itself resolves — and this driver used
 *     to let every bit of that reach `dispatchSessionUpdate`/`mapFxUpdate`
 *     (only the recovery sentinel's OWN terminal-summary-line suppression
 *     protected against a stale line; the structured tool/assistant frames
 *     themselves would have landed as duplicate `tool_use`/`tool_result`/
 *     `assistant` events on the resume run's own event stream, `seq`/dedup
 *     keys minted fresh per turn so nothing would have caught them). Fixed
 *     here: `handleServerNotification` now drops every `session/update`
 *     notification while `state.replaying` is true UNLESS its
 *     `sessionUpdate` is `session_info_update` — the run's persisted events
 *     already cover that history (identical rationale to the `session/load`
 *     discard), and live turn output only starts once `session/prompt`
 *     itself is sent. See `FxSessionState.replaying`'s doc and the
 *     `session/resume` bullet above for what still gets through.
 *   - **Session titles are now LLM-generated in the background (0.0.9+)**
 *     (`prompt.zig maybeStartAcpTitleTask`, gated by a `session_titles`
 *     setting) — still rides `session_info_update {title, updatedAt}`
 *     exactly as before; no driver change.
 *   - **The `subagent` tool gained `model`/`effort` overrides and mid-task
 *     feedback (0.0.9+)** — tool inventory names are otherwise unchanged;
 *     every `tool_call` still renders generically here regardless of name.
 *   - **Cosmetic: `-c`/`--continue`'s help copy changed** ("latest" →
 *     "remembered" workspace session) — no behavior change.
 *   - **Everything else is confirmed UNCHANGED through 0.0.10** by the full
 *     source diff and the re-run probe against 0.0.8: the `fx acp` flag set
 *     (`--model`/`--log-file`, `--context-limit` still rejected after
 *     `acp`); `initialize` leniency and the `-32600` credential-gate texts
 *     (missing vs. invalid, generic vs. provider-specific); the 12-method
 *     surface (`session/{cancel,close,list,load,new,prompt,remove,
 *     request_permission,resume,set_config_option,set_mode,update}`); the
 *     eight `session/update` writers (`plan`/`current_mode_update` still
 *     have no writer); the `stopReason` vocabulary; `session/prompt`'s
 *     `usage` shape; `continueRecovery` and its "No paused model response to
 *     continue" text (`prompt.zig:748`, byte-unchanged);
 *     `model_response_recovery.zig` is a 0-diff (the retry-storm state
 *     machine); permission option kinds (`allow_once`/`allow_always`/
 *     `reject_once`); the hard-wired reviewer `openai/gpt-5.6-luna` and its
 *     deny-on-403 behavior; the held/denied JSON shape; `FX_PERMISSION_MODE`
 *     (`yolo`/`auto`/`ask`, `full-access`→`yolo`, an invalid/unrecognized
 *     value still falling back silently to fx's own `auto`); all 60 `FX_*`
 *     env vars (still no `FX_HOME`); the `status --json`/`models --json`
 *     field shapes; the unauthenticated Gateway catalog, which read **247**
 *     ids on all three of the 0.0.8, 0.0.9 and 0.0.10 binaries on
 *     2026-09-14 (every curated id present on all three); the default model
 *     `moonshotai/kimi-k3`; 12-char base64url session ids; the `~/.fx/`
 *     on-disk layout; the `.mcp.json` project-config merge
 *     (`mcp_servers.zig` 0-diff); and the `session/set_mode` registry
 *     (`code`→`auto`, `ask`→`ask`, no `yolo` mode id — superseded in 0.0.14,
 *     see below). Build revisions for the record: v0.0.9 = `e26e97ec4040`,
 *     v0.0.10 = `1210c2756ea8`.
 *
 * ── Facts new in fx 0.0.11–0.0.14 (release notes + a source diff
 *    v0.0.10…v0.0.14 of `src/acp/*` + ACP probes of the 0.0.14 release
 *    binary in an isolated HOME, dated 2026-10-22;
 *    docs/plans/fx-0.0.14-and-cursor-updates-investigation.md §1a) ──
 *
 *   - **Modes are `auto`/`ask`/`full-access` (0.0.14); `code` is gone.**
 *     `session/set_mode` now rejects an unknown id (`-32602 "Unknown
 *     mode"`) and, for a known one, SAVES it as `permission_mode` in the
 *     user's own `$HOME/.fx/settings.json` — the profile their interactive
 *     fx reads. That is why this driver sends NO `session/set_mode` in any
 *     mode (the old best-effort nudge flipped users' own fx profile to
 *     `ask`): `FX_PERMISSION_MODE` is the only mode channel, and 0.0.14
 *     makes the starting mode follow it (the env var overrides the saved
 *     profile value). `modes.currentModeId` now reports that real mode
 *     (`yolo` → `full-access`); it read `ask` unconditionally through 0.0.10.
 *   - **Profile MCP servers are opt-in over ACP (0.0.13).** A session loads
 *     the client's `mcpServers` plus approved project servers only; the
 *     user's profile servers load when `session/new`/`resume`/`load` carry
 *     `_meta.fx.profileMcpServers: true`. This driver sends it unless the
 *     harness turned it off (`FxLaunchOptions.profileMcpServers === false`);
 *     0.0.10 accepts the field and ignores it, so there is no version gate.
 *   - **Transient failures no longer pause the turn (0.0.11).** fx keeps
 *     retrying (slowing billable retries to one a minute after 15 minutes;
 *     connection loss waits on liveness probes), so the `paused` → `refused`
 *     → Resume path is now rare. 0.0.14 adds the terminal recovery state
 *     `failed` (`kind: terminal_provider_error`, `action` not `paused` —
 *     e.g. `request_limit_reached`, a stalled stream), not resumable; the
 *     summary-line path in `mapFxUpdate` emits its line like any other
 *     terminal transition. New vocabulary: causes `connectivity_lost`/
 *     `compaction_prepared`, action `checking_liveness`, `requiredAction`
 *     `surface_stall`. `continueRecovery` still exists.
 *   - **Speed lanes ride `configOptions` (0.0.13/0.0.14)** — `{id:"fast"}`
 *     on models with a fast lane and `{id:"ultrafast"}` on Gateway models
 *     with that capability, each `type:"select"` with `currentValue`
 *     `"true"`/`"false"`, set via `session/set_config_option`. Setting one
 *     clears the other, and ultrafast wins if both were on. See
 *     `applyFxSpeed`. The `effort` option equals the model's `models
 *     --json` `efforts` plus `auto`.
 *   - **Structured notices (0.0.14).** A client advertising
 *     `clientCapabilities.session.notices` (any non-null value) receives
 *     `{sessionUpdate:"notice", severity, title}` — shown to the user,
 *     never part of the session history — instead of `[context] …` agent
 *     text. Mapped to one status line (see `mapFxUpdate`).
 *   - **Tool-call identity (0.0.14).** `tool_call` (never
 *     `tool_call_update`) carries `_meta.fx.toolCall {internal, mcp?{server,
 *     tool}}`. `internal: true` marks fx's own discovery steps
 *     (`capability_search`, `mcp_select_tool`); the mapper stamps both the
 *     `tool_use` and its later `tool_result` so renderers can hide them.
 *   - **Steering (0.0.13/0.0.14, source-verified `server.zig
 *     handleSteeringPrompt`/`publishSteeringOutcomes`).** The capability is
 *     `initialize.result.agentCapabilities._meta.fx.steering === true` (no
 *     `_meta` at all on 0.0.10). A steer is a second `session/prompt` sent
 *     while the main one runs; it MUST carry `_meta.fx.steer: true` (without
 *     it fx answers "Prompt already in progress"). fx joins it to the running
 *     turn at the next safe boundary and DEFERS its reply until the turn
 *     ends, writing it right AFTER the main prompt's response:
 *     `{stopReason, _meta:{fx:{steering:"absorbed"}}}` when the model saw
 *     it; on a non-cancelled turn one still queued at the end is a JSON-RPC
 *     error `-32600` "Steering prompt was not delivered because the turn
 *     ended first; send it as a new prompt"; on a cancelled turn it is
 *     `{stopReason:"cancelled", _meta:{fx:{steering:"dropped"}}}`; when the
 *     main turn itself ended in an RPC error, every steer (absorbed ones
 *     too) gets that same error. A steer arriving after the turn stopped
 *     taking input is started by fx as the NEXT turn in the same process.
 *     Limits: 64 KiB per message (`-32602` "Steering prompt text exceeds the
 *     64 KiB limit"), 1 MiB queued (`-32600` "Steering queue is full"); text
 *     content blocks only. Delivered text is replayed as
 *     `user_message_chunk` carrying `_meta.fx.steering` (silent in the
 *     mapper — agetor writes its own user event at send time). See
 *     `steerFx`/`settlePendingSteers` for how agetor maps outcomes.
 *   - **`stopReason: "yielded"` (0.0.14)** is sent only when the host gave
 *     the turn a deadline; agetor never does, so it stays in the switch's
 *     generic default. `usage_update` drops `cost` (0.0.14).
 *   - **Environment and lifecycle:** commands fx launches get `AI_AGENT=fx`
 *     (0.0.14). Since 0.0.13 processes the shell tool started stop when fx
 *     exits — with one `fx acp` child per turn, a dev server an agent starts
 *     in one turn dies when that turn ends. 0.0.14 release binaries need
 *     macOS 15 or later. `fx --help` still contains "coding agent", so the
 *     `FX_HELP_MARKER` probe is unchanged.
 *
 * ── Facts new in fx 0.0.15 (release notes + a source diff v0.0.14…v0.0.15
 *    + isolated-HOME ACP probes of the 0.0.15 release binary + an offline
 *    replay through a fake `openai-chat-completions` provider, dated
 *    2026-10-28; docs/plans/fx-0.0.15-upgrade-investigation.md) ──
 *
 *   - **Shell takes top-level arguments.** 0.0.14 advertised `shell`,
 *     `subagent` and `read_tool_result` as one required `request` object,
 *     and a model that sent it as a JSON string got `invalid_shell_request`
 *     on every call, before any permission check. Nothing here changes for
 *     it; `checkHarness` nudges older installs to `fx upgrade`.
 *   - **A session is saved once its first turn starts.** Resume and load of
 *     an id whose first prompt never began answer `-32602 "Session not
 *     found"`; `runFxTurn` then starts a fresh session (`isFxSessionNotFound`,
 *     `fxSessionNotFoundStatus`), except on a `continueRecovery` turn.
 *   - **`continueRecovery` needs a libfx journal**, which agetor never
 *     opens: `-32602 "This session does not support durable recovery"`. The
 *     orchestrator gates Resume on the installed version
 *     (`fxSupportsContinueRecovery`), so this driver never sends it to 0.0.15
 *     in practice; the -32602 branch in `runFxTurn` still surfaces the text.
 *   - **Resume replays nothing before its response** except, while
 *     converting a 0.0.14 (v1) session, `agent_message_chunk` notices that
 *     the `replaying` window already drops. `session/load` still replays.
 *   - **Tool results:** a shell `tool_call_update` carries the plain output
 *     (200 bytes + `... output truncated ...`), the exit code moved to
 *     `command_result.exit_code`, and a non-zero exit is `failed`; held and
 *     denied calls still carry the JSON error `fxToolReviewError` reads; a
 *     call left pending is closed `failed` when its turn ends.
 *   - **Smaller deltas:** recovery meta lost `durable` and gained the
 *     `delivering_response` action (libfx replay); `session.notices` must be
 *     an object (agetor sends `{}`); `mcpCapabilities.sse`/`acp` are false;
 *     every JSON-RPC frame is one line; profile MCP servers run on a new
 *     engine (no SSE, a local server gets only basic shell variables).
 */

/* ────────────────────────────────────────────────────────────────────────── *
 * Small constants.
 * ────────────────────────────────────────────────────────────────────────── */

/** Status line when a launch asked for an HTTP MCP server this fx can't take. */
export const FX_MCP_UNSUPPORTED_STATUS = "this harness can't take the pipeline tool; delegate with a block instead";

/** Timeout for every handshake RPC (`initialize`, `session/new`,
 *  `session/resume`, `session/load`) — NOT applied to `session/prompt`,
 *  which can legitimately run for a long time. */
const RPC_HANDSHAKE_TIMEOUT_MS = 30_000;
/** How long to let a cancelled turn's `session/prompt` response arrive on
 *  its own (with `stopReason: "cancelled"`) before we give up waiting and
 *  force-kill the process. */
const CANCEL_WAIT_MS = 3_000;
/** Grace between SIGTERM and SIGKILL when force-killing. */
const KILL_GRACE_MS = 2_000;
/** How long, once the main `session/prompt` has resolved, to wait for the
 *  deferred replies to any steers sent during the turn (fx writes them right
 *  after the main response, so this is normally instant) before treating an
 *  unanswered one as dropped. Only paid when a steer is pending. */
export const STEER_SETTLE_GRACE_MS = 2_000;
/** fx's per-message steering limit — a larger steer would only be refused
 *  with `-32602`, so `steerFx` declines it up front and the caller queues. */
const STEER_MAX_BYTES = 64 * 1024;
/** Status line emitted for a steer fx didn't deliver before its turn ended,
 *  but only when `onSteerDropped` (which receives the text) reports it
 *  re-queued it — a steer dropped on a torn-down task, or one moved to
 *  another fx harness, gets no line. */
export const FX_STEER_DROPPED_STATUS = "fx didn't take your message before the turn ended — sending it as the next turn";
/** How many trailing stderr lines to keep for death diagnostics. */
const STDERR_RING_SIZE = 20;
/** Guard against a pathological unterminated line growing stdout's line
 *  buffer without bound — fx's own inbound cap is 8 MiB; ours is a looser
 *  backstop purely against a runaway/misbehaving process. Treated as death. */
const MAX_STDOUT_BUFFER_BYTES = 32 * 1024 * 1024;
/** Bound on a `session_info_update` title before it's emitted as the
 *  `FX_SESSION_TITLE_STATUS_PREFIX` sentinel — fx session titles are
 *  model-generated text with no length guarantee, same rationale as
 *  `extractFxProviderValue`'s 64-char provider-value bound below: an
 *  absurdly long title (bug, or a hostile/misbehaving fx binary) rides
 *  straight into a run-row chip with no truncation of its own. Exported for
 *  the mapper test. */
export const FX_SESSION_TITLE_MAX_LEN = 200;

/** Agetor's permission mode, as agents.ts passes it through. Narrowed
 *  locally (not reused from shared/types.ts) so the policy switch in
 *  `respondPermissionRequest` is exhaustive over exactly `yolo`/`auto`/
 *  `ask` — `AgentRunOptions.mode` itself stays `string | null`, same as
 *  every other agent kind. */
export type FxMode = "yolo" | "auto" | "ask";

/* ────────────────────────────────────────────────────────────────────────── *
 * Log-dir plumbing — fx owns and writes its own `--log-file`; we only make
 * sure the directory exists so `fx acp` doesn't fail to open it.
 * ────────────────────────────────────────────────────────────────────────── */

function ensureLogDirForArgv(argv: string[]): void {
  const idx = argv.indexOf("--log-file");
  if (idx === -1 || idx + 1 >= argv.length) return;
  const logFile = argv[idx + 1]!;
  const dir = path.dirname(logFile);
  if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
}

/** Pulls the value immediately following `flag` out of `argv` — used by
 *  `spawnFxViaAcp` to recover the launch model id from `--model <id>` when
 *  `FxLaunchOptions.model` isn't supplied (see its doc comment). Returns
 *  `undefined` when the flag is absent or is the last element. */
function argvValueAfter(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

/* ────────────────────────────────────────────────────────────────────────── *
 * JSON-RPC message shapes (loose — fx's actual payloads are the source of
 * truth; these are just enough structure to dispatch safely).
 * ────────────────────────────────────────────────────────────────────────── */

interface AcpEnvelope {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface PendingRpc {
  resolve: (reply: { result: unknown; seq: number }) => void;
  reject: (err: Error) => void;
}

/** One steer sent during the running turn, awaiting fx's deferred reply. */
interface PendingSteer {
  text: string;
  /** The `queued_inputs` id of the message. A run on a host records it with the line, so a replay sends the steer again. */
  msg?: string;
  /** Set the moment the reply line is read (`absorbed` or not), or when it is known not to come. Read synchronously. */
  settled?: "absorbed" | "dropped";
}

/** The reply to the turn's main `session/prompt`, kept until the steers' replies are in (or the grace ran out). */
interface PromptReply {
  result?: { stopReason?: string; usage?: unknown };
  error?: RpcError;
}

/** Registers the card of one permission request. `cardId` is a function of the run and the request id, so a replay of
 *  the request makes the same card again (T60 wires it into `interactions.ts`, which picks a random id today). */
export type FxRegisterPermission = (args: {
  cardId: string;
  taskId: string;
  runId: string;
  toolCall: FxPermissionToolCall;
  options: FxPermissionOption[];
  mode: FxMode;
}) => { id: string; answer: Promise<FxPermissionAnswer> };

const defaultRegisterPermission: FxRegisterPermission = ({ cardId: _cardId, ...args }) => registerFxPermission(args);

/** The card of one `session/request_permission` request, with the id every replay of the request derives again. */
export function fxCardId(runId: string, rpcId: number | string): string {
  return `fx-permission:${runId}:${typeof rpcId}:${rpcId}`;
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Session state.
 * ────────────────────────────────────────────────────────────────────────── */

interface FxSessionState {
  taskId: string;
  runId: string;
  /** How the child is reached: a direct child (today's default) or an agent host (docs/architecture/harness-fx.md). */
  transport: AcpTransport;
  mode: FxMode;
  onChunk: ChunkHandler;
  onSessionId?: (id: string) => void;
  registerPermission: FxRegisterPermission;
  /** The ids of every row this driver saves: a function of the run and the host log record (`fx-events.ts`). */
  ids: FxRowIds;
  /** The log record of the line being handled. */
  curSeq: number;
  /** The log record the driver's own rows (status lines of the handshake, the settle) name. It is the record of the
   *  reply the awaiting code resumed on (set where the await resumes), never "the last line read": the lines of a
   *  chunk are all dispatched before an `await` continues, so that would differ between a live run and a replay. */
  rowSeq: number;

  nextRpcId: number;
  pending: Map<number, PendingRpc>;
  stderrRing: string[];
  /** The timers of the handshake steps, so an abandoned handshake leaves none behind. */
  stepTimers: Set<ReturnType<typeof setTimeout>>;

  sessionId: string | null;
  /** The session step is over (a `session/new`, `session/resume` or `session/load` answered). */
  sessionReady: boolean;
  /** Log-only: updates are not this run's until the `session/new` or `session/load` reply line is seen. */
  logOnlyGate: boolean;
  /** Set while a `session/load` fallback is awaiting its response, so the
   *  replayed `session/update` history it carries is discarded (the run's
   *  own persisted events already cover it). */
  suppressUpdates: boolean;
  /** The id of that `session/load` request: its reply line ends the discard, in log-only mode too. */
  suppressRpcId?: number;
  /** ACP request id → interactions-registry card id, for every currently
   *  OPEN `fx_permission` card (ask/auto mode only — yolo/unknown-mode
   *  requests never register a card, they answer synchronously and never
   *  appear here). `cancelFxTurn`'s drain loop and `settleFx`'s card sweep
   *  use this to resolve the registry entry (`answerFxPermission`) instead
   *  of `respondRpc`-ing directly — see the file header's "Settlement
   *  invariant" note. Entries are removed by `respondPermissionRequest`
   *  itself once its `await answer` resolves. */
  cardIdByRequestId: Map<number | string, string>;
  seenLineUuids: Set<string>;
  /** Folds `agent_message_chunk`/`agent_thought_chunk` deltas into whole
   *  messages — every chunk passes through it via `emit`; see the class
   *  doc for the flush boundaries. */
  coalescer: FxTextCoalescer;
  /** Last non-placeholder `session_info_update` title emitted this turn —
   *  carried forward across `dispatchSessionUpdate` calls (each of which
   *  builds a fresh `FxUpdateCtx`, since `mapFxUpdate` itself is otherwise
   *  pure) so a repeated identical title is deduped instead of re-emitted.
   *  See the `session_info_update` case in `mapFxUpdate` and the file
   *  header's session-title fact. */
  lastTitle?: string;
  /** JSON of the last `FX_RECOVERY_STATUS_PREFIX` sentinel body emitted this
   *  turn — carried forward across `dispatchSessionUpdate` calls the same
   *  way `lastTitle` is, so an identical consecutive recovery payload (fx
   *  resends the same `modelResponseRecovery` object more than once) is
   *  deduped instead of re-emitted. See the `session_info_update` case in
   *  `mapFxUpdate`. */
  lastRecoveryJson?: string;
  /** True from the moment `session/resume` is sent until its response
   *  settles (success or error) — see `runFxTurn`. fx replays the session's
   *  prior `session/update` history onto the NEW run while this is true —
   *  as of fx 0.0.9 that's a STRUCTURED replay (real `tool_call`/
   *  `tool_call_update`/`agent_message_chunk` frames, source-verified
   *  `sessions.zig sendPendingRecoveryUpdate`/`sendExecutionHistory`; 0.0.8
   *  sent one undifferentiated text blob instead). `handleServerNotification`
   *  drops EVERY content kind while this flag is true — `agent_message_chunk`,
   *  `agent_thought_chunk`, `tool_call`, `tool_call_update`, `usage_update`,
   *  and any future variant — the run's own persisted events already cover
   *  that history. `session_info_update` is the one kind still forwarded to
   *  `dispatchSessionUpdate`/`mapFxUpdate`, since it carries the two
   *  sentinels a resume run still needs LIVE: the recovery sentinel (so this
   *  run's own paused/resumed state derives correctly — it still emits with
   *  a `replayed: true` marker, but its terminal paused/recovered SUMMARY
   *  LINE is suppressed, since that line already reached the transcript on
   *  the run where the pause actually happened and re-firing it on every
   *  resume would spam a stale explanation into every follow-up turn) and
   *  the session-title sentinel.
   *
   *  **Cleared in `handleLine`, not in the `await sendRpc(...)` continuation
   *  in `runFxTurn`.** The lines of one stdout chunk are all dispatched to
   *  `handleLine` before the `await` on the `session/resume` call resumes as a
   *  microtask. So a `session/update` notification fx writes into the SAME
   *  chunk as the `session/resume` response — after the response line, still
   *  before agetor's own `session/prompt` — would reach
   *  `handleServerNotification` while `replaying` was still `true` if the flag
   *  were only flipped by the awaiting code, dropping a genuinely-live update
   *  as if it were replay. `handleLine`'s reply branch clears `replaying` (and
   *  `lastRecoveryJson`, `replayRpcId`) the instant it observes the matching
   *  reply line, which is correctly ordered relative to every other line in
   *  that same chunk; `runFxTurn`'s resets after `await sendRpc(...)` resolves
   *  are kept as belt-and-braces (idempotent). See `replayRpcId`. */
  replaying?: boolean;
  /** The JSON-RPC id of the in-flight `session/resume` call, set right
   *  before it is issued and read (then cleared) by `handleLine`'s reply
   *  branch to know WHICH reply line means "the replay window closed" — see
   *  `replaying`'s doc above. Cleared on both the success and error reply
   *  paths. */
  replayRpcId?: number;
  /** Set when a `paused` recovery update arrives while `replaying` is true
   *  — i.e. `session/resume` replayed a paused checkpoint onto this run.
   *  Read once a NORMAL (non-`continueRecovery`) `session/prompt` call has
   *  actually RESOLVED with a result (any stopReason) — never before it's
   *  sent, and never on an RpcError/timeout/death path, all of which leave
   *  this flag untouched: fx consumes the checkpoint the moment an ordinary
   *  prompt runs (`prompt.zig` closes the interrupted turn), so the settle
   *  emits a `{state:"cleared"}` sentinel and resets this flag right after
   *  the prompt resolves — otherwise a succeeded follow-up turn would still
   *  show a stale Resume affordance from the replayed pause, and (the bug
   *  this timing fixes) a transport-level prompt failure would wrongly clear
   *  the Resume affordance for a checkpoint that's actually still intact in
   *  fx. */
  replayedPaused?: boolean;
  /** The last NON-replayed recovery payload observed this turn (i.e. one
   *  that arrived live, not via `session/resume`'s history replay) — read by
   *  the `refused`/`refusal` stopReason branch to enrich the "fx turn
   *  ended: …" status line when this run itself is the one that paused. */
  lastRecovery?: FxRecoveryPayload;
  /** True once this turn has already emitted the "held tool call" guidance
   *  status line (see the `tool_call_update` case in `mapFxUpdate`) — caps
   *  it at one per run even if fx holds several tool calls in a row for the
   *  same reason. */
  reviewHeldWarned?: boolean;
  /** `toolCallId`s whose `tool_call` carried `_meta.fx.toolCall.internal:
   *  true` (fx ≥0.0.14) — the flag rides only the `tool_call`, never the
   *  `tool_call_update`, so `mapFxUpdate` remembers the id here to stamp the
   *  matching `tool_result` too. Shared by reference with every
   *  `FxUpdateCtx` `dispatchSessionUpdate` builds. */
  internalToolIds: Set<string>;

  /** `initialize.result.agentCapabilities._meta.fx.steering === true` (fx
   *  ≥0.0.13). Gate for `steerFx`. */
  steeringSupported: boolean;
  /** True from the moment the main `session/prompt` is written until it
   *  resolves (result or error). A steer is only possible inside that
   *  window — fx answers a steer outside it by starting a new turn. */
  promptInFlight: boolean;
  /** The id of the main `session/prompt`, once written. Its reply line ends the turn. */
  promptRpcId?: number;
  /** The main prompt's reply, once read; the turn concludes when every steer is answered, or the grace ran out. */
  promptReply?: PromptReply;
  /** The turn's end has been worked out (exactly once). */
  concluded: boolean;
  /** `continueRecovery` turns send no prompt text and clear nothing at the end. */
  continueRecovery: boolean;
  /** The launch model id, for the breadcrumbs of effort and speed. */
  model?: string;
  /** Steers sent this turn, keyed by their JSON-RPC id. An entry is deleted
   *  the moment it is reported (`reportSteerOutcomes`), which is what makes
   *  every dropped steer reach `onSteerDropped` exactly once. */
  pendingSteers: Map<number, PendingSteer>;
  /** See `FxLaunchOptions.onSteerDropped`. */
  onSteerDropped?: FxLaunchOptions["onSteerDropped"];
  /** `STEER_SETTLE_GRACE_MS` unless a test overrides it. */
  steerSettleGraceMs: number;
  graceTimer?: ReturnType<typeof setTimeout>;

  resolved: boolean;
  /** The core let go of the transport: nothing more is emitted and nothing settles (a host owns the agent). */
  detached: boolean;
  /** The handshake is not followed any more (log-only, §3.1 rule 5): lines are only mapped. */
  logOnly: boolean;
  /** The agent's stdout has ended. */
  ended: boolean;
  killRequested: boolean;
  /** Set the moment a cancel is requested — from then on, any inbound
   *  `session/request_permission` (including one racing the cancel drain or
   *  arriving during the post-cancel grace window) is answered `cancelled`
   *  instead of going through the normal allow/reject policy, per ACP's
   *  cancellation contract. */
  cancelRequested: boolean;
  /** The turn settled on a record the log already held (or while the replay still ran): its end is the log's, not
   *  this core's own. */
  settledInReplay: boolean;
  /** The highest record number delivered as part of the replay (-1: none). A turn that ends on a record at or
   *  below it ended before this core read the log, even when the awaiting code resumes after the replay is over. */
  lastReplaySeq: number;
  resolveDone: (code: number) => void;
  /** Resolves the moment `resolveDone` fires — the same promise returned to
   *  the caller as `SpawnedAgent.done`, kept on state as well so
   *  `waitUntilResolved` can race it instead of polling. */
  done: Promise<number>;
}

const fxSessions = new Map<string, FxSessionState>(); // taskId -> state

/** The direct children this process started. A host owns its agent and outlives the core, so only a direct child is
 *  ever reaped; there are no exit or signal hooks here (docs/architecture/harness-fx.md). */
const liveDirectTransports = new Set<AcpTransport>();

/** Kill every direct fx child. `headless.ts` calls it on shutdown; a child on a host is not touched. */
export function reapLiveFxProcs(): void {
  for (const transport of liveDirectTransports) {
    try {
      transport.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Wire I/O.
 * ────────────────────────────────────────────────────────────────────────── */

function writeMessage(state: FxSessionState, msg: Record<string, unknown>, meta?: { msg?: string }): void {
  if (state.detached) return;
  try {
    state.transport.writeLine(JSON.stringify(msg), meta);
  } catch {
    // Pipe already closed — the process is dead or dying. The end-of-output
    // handler settles the turn; nothing to do here beyond not throwing out of
    // a fire-and-forget write.
  }
}

/** Writes a request and returns its id (the id is read from `nextRpcId` synchronously, so it is the one the line goes out with). */
function writeRequest(state: FxSessionState, method: string, params: unknown, meta?: { msg?: string }): number {
  const id = state.nextRpcId++;
  writeMessage(state, { jsonrpc: "2.0", id, method, params }, meta);
  return id;
}

/** A request whose reply the caller awaits. The reply carries the log record it came from. */
function sendRpc(
  state: FxSessionState,
  method: string,
  params: unknown,
  onId?: (id: number) => void,
): Promise<{ result: unknown; seq: number }> {
  const id = state.nextRpcId;
  return new Promise((resolve, reject) => {
    state.pending.set(id, { resolve, reject });
    onId?.(id);
    writeRequest(state, method, params);
  });
}

function sendNotification(state: FxSessionState, method: string, params?: unknown): void {
  writeMessage(state, { jsonrpc: "2.0", method, params });
}

function respondRpc(state: FxSessionState, id: number | string, result: unknown): void {
  writeMessage(state, { jsonrpc: "2.0", id, result });
}

function respondRpcError(state: FxSessionState, id: number | string, code: number, message: string): void {
  writeMessage(state, { jsonrpc: "2.0", id, error: { code, message } });
}

/** Shorthand for the `outcome: "cancelled"` reply every reject-fast path in
 *  the permission flow sends — the shared terminal answer for a moot,
 *  unanswerable, or already-settled request. */
function respondCancelled(state: FxSessionState, id: number | string): void {
  respondRpc(state, id, { outcome: { outcome: "cancelled" } });
}

/** Try each kind in `preferredKinds`, in order, and answer `selected` with
 *  the first option whose `kind` matches; if none match, answer `cancelled`
 *  — unless `fallbackToFirstOption` is set, in which case any offered
 *  option (regardless of kind) is taken rather than cancelling outright.
 *  Shared by the yolo (`allow_once` → `allow_always` → any option) and
 *  fail-closed (`reject_once` → `reject_always` → cancelled, deliberately
 *  no first-option fallback — an unrecognized request must never silently
 *  become an allow) synchronous-answer arms of the permission policy. Over a
 *  host the same two policies are the launch policy (`fxHostAutoReply`), and
 *  the host answers instead of this code. */
function answerByKind(
  state: FxSessionState,
  id: number | string,
  options: Array<{ optionId: string; kind?: string }>,
  preferredKinds: string[],
  fallbackToFirstOption = false,
): void {
  let chosen: { optionId: string; kind?: string } | undefined;
  for (const kind of preferredKinds) {
    chosen = options.find((o) => o.kind === kind);
    if (chosen) break;
  }
  if (!chosen && fallbackToFirstOption) chosen = options[0];
  if (chosen) {
    respondRpc(state, id, { outcome: { outcome: "selected", optionId: chosen.optionId } });
  } else {
    respondCancelled(state, id);
  }
}

/** Thrown only by `withTimeout`'s own timer — never by fx. Distinguishing it
 *  by class (not by matching the message text) is what lets `isTimeoutError`
 *  tell "we gave up waiting" apart from an fx-supplied error whose message
 *  happens to start with the same words (see `isTimeoutError`). */
class RpcTimeoutError extends Error {}

/** Rejection shape for a real JSON-RPC error reply from fx (as opposed to
 *  `RpcTimeoutError`, which is ours). `code` is the JSON-RPC error code —
 *  callers use it to distinguish a credential re-check failure (`-32600`,
 *  see the header's "Facts verified against fx 0.0.5 through 0.0.10" section)
 *  from every other protocol error, without re-parsing `message`. The message
 *  text itself is UNCHANGED from before this class existed
 *  (`"<fx message> (code <n>)"`) so every existing message-based assertion
 *  still holds — `code` is purely additive. `rawMessage` is fx's error
 *  message BYTE-FOR-BYTE, with no `(code <n>)` suffix appended — callers
 *  that need to surface fx's own text verbatim (the `session/load` and
 *  `session/prompt` `-32600` catches in `runFxTurn`) read `rawMessage`
 *  instead of `message`. Falls back to the composed `message` on the rare
 *  reply that omits `error.message` entirely. */
class RpcError extends Error {
  code: number | undefined;
  rawMessage: string;
  /** The host log record of the error reply (the ids of the rows it causes name it). */
  seq: number;
  constructor(message: string, code: number | undefined, rawMessage?: string, seq = 0) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.rawMessage = rawMessage ?? message;
    this.seq = seq;
  }
}

/** fx's answer to `session/resume`/`session/load` for an id it doesn't have:
 *  `-32602 "Session not found"` (`src/acp/sessions.zig:635, 1384`). */
function isFxSessionNotFound(err: unknown): boolean {
  return err instanceof RpcError && err.code === -32602 && /session not found/i.test(err.rawMessage);
}

/** The status line a follow-up posts when it starts over in a new session. */
export function fxSessionNotFoundStatus(sessionId: string): string {
  return `previous fx session ${sessionId} not found — starting a fresh session (earlier context didn't carry over)`;
}

/** A handshake request, awaited with a timeout. The clock starts when sending is on (`transport.onLive`): it is off
 *  while a replay runs, since the reply may be many records away. Resumes with `state.rowSeq` at the reply's record. */
async function call(state: FxSessionState, method: string, params: unknown, onId?: (id: number) => void): Promise<unknown> {
  const reply = sendRpc(state, method, params, onId);
  try {
    const r = await withTimeout(state, reply, RPC_HANDSHAKE_TIMEOUT_MS, method);
    state.rowSeq = r.seq;
    return r.result;
  } catch (err) {
    if (err instanceof RpcError) state.rowSeq = err.seq;
    throw err;
  }
}

function withTimeout<T>(state: FxSessionState, p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let over = false;
    state.transport.onLive(() => {
      if (over || state.detached) return;
      timer = setTimeout(() => reject(new RpcTimeoutError(`timed out waiting for ${label} (${ms}ms)`)), ms);
      state.stepTimers.add(timer);
    });
    const done = (): void => {
      over = true;
      if (timer) {
        clearTimeout(timer);
        state.stepTimers.delete(timer);
      }
    };
    p.then(
      (v) => { done(); resolve(v); },
      (e) => { done(); reject(e instanceof Error ? e : new Error(String(e))); },
    );
  });
}

/** Stop following the handshake (log-only, or the core let go): no timer is left running and no awaiting step
 *  resumes. The awaiting code is dropped with its promises, not rejected, so nothing it would emit is emitted. */
function abandonHandshake(state: FxSessionState): void {
  for (const t of state.stepTimers) clearTimeout(t);
  state.stepTimers.clear();
  state.pending.clear();
}

/** A status line of the driver's own, named after the record the awaiting code resumed on (`state.rowSeq`). */
function emitStatus(state: FxSessionState, data: string, seq: number = state.rowSeq): void {
  emit(state, "status", data, state.ids.next("status", seq));
}

/** Emit a chunk through the run's `line_uuid` dedup gate, mirroring the other
 *  drivers' `seenLineUuids` pattern (as the other drivers do),
 *  then through the session's `FxTextCoalescer`: an `assistant`/`thinking`
 *  delta is buffered rather than delivered, and any other chunk first
 *  flushes whatever text is buffered ahead of itself — so every non-text
 *  event (a status line, a tool call, fx's own diagnostics) lands *after*
 *  the prose that preceded it, exactly as the wire ordered them, and that
 *  prose lands as ONE event. `flushText` is the explicit counterpart for
 *  the message boundaries that aren't chunks: an inbound permission
 *  request and settlement. */
function emit(
  state: FxSessionState,
  stream: RunEventStream,
  data: string,
  lineUuid?: string,
  // ACP `messageId` (fx ≥0.0.8) — consumed by the coalescer's flush-on-change
  // rule only; `deliver` never forwards it (ChunkHandler is (stream, data, lineUuid)).
  messageId?: string,
): void {
  // A settled turn emits nothing: pumpStdout keeps dispatching whatever
  // lines remain in the pipe until SIGTERM actually closes the stream, and
  // those trailing updates would otherwise append events to a run the
  // orchestrator has already finalized (or, post-delete, to a missing row).
  if (state.resolved || state.detached) return;
  if (lineUuid) {
    if (state.seenLineUuids.has(lineUuid)) return;
    state.seenLineUuids.add(lineUuid);
  }
  deliver(state, state.coalescer.push({ stream, data, lineUuid, messageId }));
}

/** Deliver whatever text the coalescer is holding — a no-op when it holds
 *  nothing. Same settled-turn gate as `emit`. */
function flushText(state: FxSessionState): void {
  if (state.resolved || state.detached) return;
  deliver(state, state.coalescer.flush());
}

function deliver(state: FxSessionState, chunks: FxChunk[]): void {
  for (const c of chunks) state.onChunk(c.stream, c.data, c.lineUuid);
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Inbound line dispatch.
 * ────────────────────────────────────────────────────────────────────────── */

function handleLine(state: FxSessionState, line: string, meta: AcpLineMeta): void {
  if (state.detached) return;
  state.curSeq = meta.seq;
  if (meta.replay && meta.seq > state.lastReplaySeq) state.lastReplaySeq = meta.seq;
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: AcpEnvelope;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    emitStatus(state, `fx acp: malformed line from stdout: ${trimmed.slice(0, 200)}`, meta.seq);
    return;
  }

  const hasId = msg.id !== undefined;
  const isReply = hasId && ("result" in msg || "error" in msg);
  if (isReply) {
    const id = typeof msg.id === "number" ? msg.id : Number(msg.id);
    // Close the `session/resume` replay window the instant its reply LINE
    // is observed, not whenever `runFxTurn`'s `await` happens to resume as a
    // microtask — see `FxSessionState.replaying`'s doc for why those can
    // differ within one stdout chunk. Covers both the success and error
    // reply shapes (and a log-only run, whose handshake is not followed).
    if (state.replaying && state.replayRpcId === id) {
      state.replaying = false;
      state.lastRecoveryJson = undefined;
      state.replayRpcId = undefined;
    }
    if (state.suppressRpcId === id) {
      state.suppressUpdates = false;
      state.suppressRpcId = undefined;
    }
    if (state.logOnly) {
      handleLogOnlyReply(state, msg, id, meta);
      return;
    }
    if (id === state.promptRpcId) {
      onMainPromptReply(state, msg, meta.seq);
      return;
    }
    const steer = state.pendingSteers.get(id);
    if (steer) {
      onSteerReply(state, steer, msg);
      return;
    }
    const pending = state.pending.get(id);
    if (!pending) return; // stale/unknown id — ignore
    state.pending.delete(id);
    if (msg.error) {
      const rawMessage = msg.error.message ?? "fx acp error";
      pending.reject(new RpcError(`${rawMessage} (code ${msg.error.code ?? "?"})`, msg.error.code, rawMessage, meta.seq));
    } else {
      pending.resolve({ result: msg.result, seq: meta.seq });
    }
    return;
  }

  if (typeof msg.method === "string" && hasId) {
    handleServerRequest(state, msg.method, msg.id!, msg.params, meta);
    return;
  }

  if (typeof msg.method === "string") {
    if (state.logOnly && state.logOnlyGate) return; // the history `session/load` replays is not this run's
    handleServerNotification(state, msg.method, msg.params, meta.seq);
    return;
  }

  // Neither a reply, a request, nor a notification — forward-compat ignore.
}

/** Log-only: the handshake is not followed. Updates are mapped, open requests become cards, and the turn ends when
 *  every `session/prompt` the log holds has its reply (`meta.allPromptsReplied`, §3.1 rule 5). */
function handleLogOnlyReply(state: FxSessionState, msg: AcpEnvelope, id: number, meta: AcpLineMeta): void {
  if (meta.sessionReply && !msg.error) {
    // The history `session/load` replays comes before this reply and is not this run's: the gate opens on it.
    state.logOnlyGate = false;
    state.sessionReady = true;
    const reported = (msg.result as { sessionId?: unknown } | null | undefined)?.sessionId;
    if (typeof reported === "string") {
      state.sessionId = reported;
      state.onSessionId?.(reported);
    }
    return;
  }
  if (!meta.promptReply) return;
  // The log's own request ids, not this driver's (a driver of another version numbers its requests differently):
  // the first prompt reply the log holds is the main prompt's, the steers' deferred replies follow it.
  if (state.promptReply === undefined) {
    state.promptRpcId = id;
    state.promptReply = promptReplyOf(msg, meta.seq);
  }
  if (meta.allPromptsReplied === true && state.promptReply) {
    // No steer outcome is known from a log the driver did not follow: anything still pending is dropped.
    state.promptInFlight = false;
    concludeTurn(state);
  }
}

function promptReplyOf(msg: AcpEnvelope, seq: number): PromptReply {
  if (msg.error) {
    const rawMessage = msg.error.message ?? "fx acp error";
    return { error: new RpcError(`${rawMessage} (code ${msg.error.code ?? "?"})`, msg.error.code, rawMessage, seq) };
  }
  return { result: msg.result as PromptReply["result"] };
}

function handleServerRequest(
  state: FxSessionState,
  method: string,
  id: number | string,
  params: unknown,
  meta: AcpLineMeta,
): void {
  if (method === "session/request_permission") {
    // `void`d because ask/auto mode now `await`s a card answer that may take
    // arbitrarily long (a human, not a promise that resolves this tick) —
    // handleServerRequest itself must stay synchronous so the stdout pump
    // (single-threaded line dispatch loop) never stalls behind an open card
    // while later lines (including a RACING session/cancel notification's
    // effects) keep arriving. A carded (ask/auto) request's id lands in
    // `cardIdByRequestId` synchronously, inside respondPermissionRequest,
    // before its `await answer` — that's the only bookkeeping a later
    // cancelFxTurn/settleFx sweep needs; a non-carded (yolo/unknown) request
    // answers synchronously with no await in between, so it's never still
    // pending by the time a sweep could run.
    //
    // Fail closed: `registerFxPermission`'s synchronous broadcast to SSE
    // listeners can throw through an arbitrary listener callback, and a
    // thrown rejection here must never strand fx awaiting a reply that will
    // now never come. Answer `cancelled` and drop the request's bookkeeping
    // so a later cancelFxTurn/settleFx sweep doesn't try to resolve an id
    // that's already dead.
    const at = meta.seq;
    void respondPermissionRequest(
      state,
      id,
      params as
        | {
            options?: Array<{ optionId: string; name?: string; kind?: string }>;
            toolCall?: { toolCallId?: string; title?: string; kind?: string; rawInput?: unknown };
          }
        | undefined,
      meta,
    ).catch((err) => {
      emitStatus(state, `fx acp: permission handling failed: ${errMessage(err)}`, at);
      if (meta.answered === undefined && !state.transport.answersPermissions) respondCancelled(state, id);
      state.cardIdByRequestId.delete(id);
    });
    return;
  }
  // fx advertised no fs/terminal capabilities at `initialize` — it
  // shouldn't ask for them, but don't silently ignore it if it does.
  emitStatus(state, `fx acp: unsupported request from agent: ${method}`, meta.seq);
  // The log holds the answer already: it is not written again.
  if (meta.answered === undefined) respondRpcError(state, id, -32601, "Method not found");
}

async function respondPermissionRequest(
  state: FxSessionState,
  id: number | string,
  params:
    | {
        options?: Array<{ optionId: string; name?: string; kind?: string }>;
        toolCall?: { toolCallId?: string; title?: string; kind?: string; rawInput?: unknown };
      }
    | undefined,
  meta: AcpLineMeta,
): Promise<void> {
  // Over a host the host's launch policy answers `yolo` and an unknown mode by itself (P7, `fxHostAutoReply`), so
  // a turn goes on with no core connected: this driver stays out of it, a second answer would reach fx twice. A
  // request the log holds the answer to (given by a card, by the host, or before an earlier replay) makes no card
  // and is not answered again. Both still end the prose before the request, as a live run does.
  if (state.transport.answersPermissions || meta.answered !== undefined) {
    flushText(state);
    return;
  }

  // A request that arrives once cancellation is underway (or after the turn
  // already settled) must not be policy-answered — in auto/yolo mode the
  // permissive arm would authorize fx to START a new tool action in the
  // middle of a user-initiated Stop. ACP's cancellation contract is that the
  // client answers such requests with outcome "cancelled". Checked BEFORE
  // ever registering a card — no card should exist for a request that's
  // already moot.
  if (state.cancelRequested || state.resolved) {
    respondCancelled(state, id);
    return;
  }

  // A permission request is a message boundary: the prose fx streamed
  // before asking ("I'll run X…") must be on the transcript before the
  // card (or an auto-answer's consequences) shows up, not only once the
  // whole turn ends. Whichever mode answers below, this ordering holds.
  flushText(state);

  const options = Array.isArray(params?.options) ? params!.options! : [];

  // Live caveat (fx 0.0.8, 2026-09-08; source-confirmed unchanged through
  // 0.0.10, 2026-09-14): in `auto` mode fx runs its OWN
  // review first, hard-wired to `openai/gpt-5.6-luna`; on an account that
  // gets HTTP 403 for that tier fx answers `decision=unavailable →
  // deny, recovery=agent_replan` and tells the model the action was held —
  // it does NOT escalate a `session/request_permission`, so this handler
  // never runs and no card appears. `ask` mode was verified live the same
  // day (options allow_once / allow_always / reject_once), and `yolo` ran
  // the tool with no request at all.
  if (state.mode === "yolo") {
    // Prefer allow_once over allow_always so an approval stays scoped to
    // this turn instead of writing a durable rule into the user's fx
    // config; falls back to any offered option rather than cancelling —
    // yolo never surfaces a card.
    answerByKind(state, id, options, ["allow_once", "allow_always"], true);
    return;
  }

  if (state.mode !== "auto" && state.mode !== "ask") {
    // Fail-closed: any unknown/future mode id takes the reject arm and
    // never surfaces a card, with no first-option fallback.
    answerByKind(state, id, options, ["reject_once", "reject_always"]);
    return;
  }

  // ask AND auto both card — auto does not auto-allow. Register an
  // fx_permission card and await its answer instead of answering
  // synchronously. `toolCall`/`options` are sanitized down to exactly the
  // fields the card needs; only `toolCallId` is guaranteed on the wire per
  // ACP's schema, so every other field is optional-checked.
  const rawToolCall = params?.toolCall;
  const toolCall: FxPermissionToolCall = {
    toolCallId: typeof rawToolCall?.toolCallId === "string" ? rawToolCall.toolCallId : "unknown",
    title: typeof rawToolCall?.title === "string" ? rawToolCall.title : undefined,
    kind: typeof rawToolCall?.kind === "string" ? rawToolCall.kind : undefined,
    rawInput: rawToolCall && "rawInput" in rawToolCall ? rawToolCall.rawInput : undefined,
  };
  const cardOptions: FxPermissionOption[] = options.map((o) => ({
    optionId: o.optionId,
    name: typeof o.name === "string" && o.name.length > 0 ? o.name : o.optionId,
    kind: o.kind,
  }));

  // ACP's schema only guarantees `toolCallId` on this request — `options`
  // may be absent or empty, and this file never trusts that silently. An
  // unanswerable card (nothing for the user to click) must never register;
  // answer cancelled up front instead, and say so out loud so a silent
  // cancel is diagnosable rather than looking like the card vanished.
  if (cardOptions.length === 0) {
    // Emit BEFORE replying: if `emit` throws (`onChunk` → `appendEvent` can,
    // e.g. a FK error against a since-deleted run), the reply below must
    // never have gone out yet, so `handleServerRequest`'s catch-all fallback
    // is the only thing that replies — see the file header's "Settlement
    // invariant" note. Reversing this order would let both this call and the
    // catch-all's `respondCancelled` write a reply for the same id.
    emitStatus(state, "fx acp: permission request had no options — auto-cancelled", meta.seq);
    respondCancelled(state, id);
    return;
  }

  const { id: cardId, answer } = state.registerPermission({
    cardId: fxCardId(state.runId, id),
    taskId: state.taskId,
    runId: state.runId,
    toolCall,
    options: cardOptions,
    mode: state.mode,
  });
  state.cardIdByRequestId.set(id, cardId);

  let answer_: FxPermissionAnswer;
  try {
    answer_ = await answer;
  } finally {
    // Whatever the outcome, this id no longer has an open card once the
    // promise settles — remove it BEFORE the state.resolved check below so
    // a concurrent cancelFxTurn/settleFx sweep racing this same tick never
    // sees (and tries to re-resolve) an id whose card has already resolved.
    state.cardIdByRequestId.delete(id);
  }

  // The turn may have settled (death, cancel-timeout force-kill, or a
  // same-tick turn-end) WHILE this card was open — the stdin pipe backing
  // `respondRpc` may already be closing/closed by the time the await above
  // returns, so a resolution arriving after settlement must not attempt a
  // reply at all (see header: Settlement invariant). The same when the core
  // let go of the transport: the answer is the next core's to write.
  if (state.resolved || state.detached) {
    return;
  }

  // A selected answer landing during cancellation must NOT become outcome
  // "selected" — ACP's contract is that every pending request answers
  // cancelled once session/cancel is sent, and a card answer racing that
  // (e.g. the HTTP answer route resolving just before cancelFxTurn's drain
  // loop reaches this id) must still lose to the cancellation.
  if (state.cancelRequested) {
    respondCancelled(state, id);
    return;
  }

  if ("cancelled" in answer_ && answer_.cancelled) {
    respondCancelled(state, id);
  } else if ("optionId" in answer_ && cardOptions.some((o) => o.optionId === answer_.optionId)) {
    // Belt-and-suspenders — the HTTP answer route validates the optionId
    // against the same request before ever calling `answerFxPermission`,
    // but a second check here costs nothing and means this driver never
    // trusts a value it didn't itself offer.
    respondRpc(state, id, { outcome: { outcome: "selected", optionId: answer_.optionId } });
  } else {
    respondCancelled(state, id);
  }
}

function handleServerNotification(state: FxSessionState, method: string, params: unknown, seq: number): void {
  if (method !== "session/update") return; // forward-compat ignore
  if (state.suppressUpdates) return; // discarding replay during session/load fallback
  const update = (params as { update?: Record<string, unknown> } | undefined)?.update;
  // While `session/resume` is replaying a prior session's history onto this
  // NEW run (0.0.9+: structured `tool_call`/`tool_call_update`/
  // `agent_message_chunk` frames — see `FxSessionState.replaying`'s doc and
  // the file header's "Facts new in fx 0.0.9" section), every content kind
  // is dropped here, before it ever reaches `dispatchSessionUpdate`/
  // `mapFxUpdate` — the run's own persisted events already cover that
  // history. `session_info_update` is the one kind still let through: it
  // carries the recovery sentinel (still needed live, so this run's own
  // paused/resumed state derives correctly — see `mapFxUpdate`'s
  // `ctx.replaying` handling for how its terminal summary line is
  // separately suppressed) and the session-title sentinel.
  if (state.replaying && update?.sessionUpdate !== "session_info_update") return;
  if (update) dispatchSessionUpdate(state, update, seq);
}

/* ────────────────────────────────────────────────────────────────────────── *
 * session/update → chunk mapping.
 * ────────────────────────────────────────────────────────────────────────── */

interface AcpContentBlock {
  type?: string;
  text?: string;
  [k: string]: unknown;
}

/** Concatenate text content blocks. Accepts either a single block object (the
 *  schema's documented shape for chunk updates) or an array of blocks
 *  defensively, and ignores any non-text block rather than erroring. */
function extractText(content: unknown): string {
  if (!content) return "";
  const blocks: AcpContentBlock[] = Array.isArray(content) ? content : [content as AcpContentBlock];
  return blocks
    .filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("");
}

/** The `tool_use` chunk's `name` field. fx ≥0.0.8's `tool_call` update
 *  carries the real tool id (`shell`, `capability_search`, `subagent`, …) in
 *  `update.name` — prefer it when present. Falls back to the pre-0.0.8
 *  `title (kind)` synthesis for a payload that omits `name` (0.0.7 and
 *  earlier, or a forward-compat gap). The human-facing `title`, when it
 *  differs from whichever name wins here, rides alongside as the `tool_use`
 *  payload's own `title` field (see the `tool_call` case below) rather than
 *  being folded into this string. */
function toolCallName(update: Record<string, unknown>): string {
  const name = typeof update.name === "string" && update.name.length > 0 ? update.name : null;
  if (name) return name;
  const title = typeof update.title === "string" && update.title.length > 0 ? update.title : null;
  const kind = typeof update.kind === "string" && update.kind.length > 0 ? update.kind : null;
  if (title && kind) return `${title} (${kind})`;
  return title ?? kind ?? "tool_call";
}

/** Generic, forward-compat payload for a tool_use chunk — mirrors cursor's
 *  approach of forwarding the inner payload as-is rather than picking apart
 *  a shape that's explicitly unstable across fx versions. Prefers
 *  `rawInput` when present (the closest fx gets to a stable "what were the
 *  args" field); falls back to the whole update otherwise. */
function toolCallInput(update: Record<string, unknown>): unknown {
  if ("rawInput" in update) return update.rawInput;
  return update;
}

/** Same idea for the terminal tool_result payload — prefers `rawOutput`,
 *  then `content`, then the whole update. */
function toolResultContent(update: Record<string, unknown>): unknown {
  if ("rawOutput" in update) return update.rawOutput;
  if ("content" in update) return update.content;
  return update;
}

/** Pull the JSON-text payload out of one ACP `ToolCallContent` array item —
 *  the wire shape `content` actually carries for a `tool_call_update` (see
 *  {@link fxToolReviewError}'s doc comment). Two variants observed/schema
 *  -valid: the documented wrapper `{ type: "content", content: { type:
 *  "text", text } }`, and a bare `{ type: "text", text }` block in case a
 *  future fx build (or another ACP-speaking harness) omits the wrapper.
 *  `undefined` for anything else — a `diff`/`terminal` item, an
 *  `image`/`resource_link` inner block, or a malformed item. */
function acpTextContentValue(item: unknown): string | undefined {
  if (!item || typeof item !== "object") return undefined;
  const obj = item as Record<string, unknown>;
  if (obj.type === "content" && obj.content && typeof obj.content === "object" && !Array.isArray(obj.content)) {
    const inner = obj.content as Record<string, unknown>;
    return inner.type === "text" && typeof inner.text === "string" ? inner.text : undefined;
  }
  if (obj.type === "text" && typeof obj.text === "string") return obj.text;
  return undefined;
}

/** `{error:{type,reason}}` out of an already-parsed plain object — shared by
 *  every {@link fxToolReviewError} input shape (object, string, and each
 *  array item's decoded text) so the "what counts as a review-held error
 *  object" rule lives in exactly one place. */
function fxToolReviewErrorFromObject(parsed: unknown): { type?: unknown; reason?: unknown } | undefined {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const err = (parsed as Record<string, unknown>).error;
  if (!err || typeof err !== "object" || Array.isArray(err)) return undefined;
  return err as { type?: unknown; reason?: unknown };
}

/**
 * Best-effort detection of fx's review-held/permission-denied error shape
 * inside a completed-or-failed tool call's result content — see the
 * `tool_call_update` case's "Held-tool guidance" comment for why this
 * exists. `content` is whatever {@link toolResultContent} produced for the
 * paired `tool_result` chunk, and its real wire shape (source-verified
 * against fx 0.0.8's `src/acp/types.zig writeToolCallUpdate` — there is no
 * `rawOutput` on a `tool_call_update` at all, ever) is an ACP
 * `ToolCallContent[]` array: `[{ type: "content", content: { type: "text",
 * text: "<held JSON string>" } }]`, where the held/denied text is
 * `{"error":{"type":"tool_review_held"|"tool_permission_denied",
 * "reason":"review_unavailable", …}}`. This function walks that array (via
 * {@link acpTextContentValue}, which also tolerates a bare `{type:"text",
 * text}` block with no wrapper), `JSON.parse`s each item's text, and returns
 * the first parsed `{error:{...}}` match. It also still accepts a plain
 * string (fx's error JSON with no ACP envelope around it at all, in case a
 * future/alternate fx build stringifies directly) and an already-parsed
 * plain object (e.g. via `rawOutput`, which this driver's own
 * `toolResultContent` prefers when present) — both pre-existing shapes this
 * driver has tolerated from the start, kept for robustness even though real
 * fx 0.0.8 traffic only ever takes the array path. Never throws — a
 * non-array/non-string/non-object `content`, an array with no text item that
 * parses to `{error:{...}}`, a string that isn't valid JSON, or a parsed
 * value with no `error` object all yield `undefined`, which the caller reads
 * the same as "not a review-held error" rather than a `type`/`reason` it has
 * to separately null-check.
 */
function fxToolReviewError(content: unknown): { type?: unknown; reason?: unknown } | undefined {
  if (Array.isArray(content)) {
    for (const item of content) {
      const text = acpTextContentValue(item);
      if (text === undefined) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        continue;
      }
      const err = fxToolReviewErrorFromObject(parsed);
      if (err) return err;
    }
    return undefined;
  }
  let parsed: unknown = content;
  if (typeof content === "string") {
    try {
      parsed = JSON.parse(content);
    } catch {
      return undefined;
    }
  }
  return fxToolReviewErrorFromObject(parsed);
}

/** One `file://` `resource_link` content block found in a completed tool
 *  call's `content` array — see {@link extractFxResourceLinks}. */
interface FxResourceLink {
  path: string;
  mimeType: string | null;
  size: number | null;
}

/**
 * Pull every `file://` `resource_link` out of a `ToolCallUpdate.content`
 * array (ACP schema: `ToolCallContent[]`, each either `{ type: "content",
 * content: ContentBlock }`, `{ type: "diff", … }` or `{ type: "terminal",
 * … }`). Only `{ type: "content", content: { type: "resource_link", uri,
 * … } }` items are relevant — diff/terminal entries and any other
 * `ContentBlock` variant (`text`, `image`, …) are ignored — and only a
 * `file://` `uri` converts to a local path (http(s)/data/other schemes
 * aren't something `SendUserFile` can represent, so those links are
 * dropped rather than mapped). An unparsable `uri` (malformed URL) is
 * skipped individually rather than failing the whole array — one bad link
 * shouldn't hide the rest.
 */
function extractFxResourceLinks(content: unknown): FxResourceLink[] {
  if (!Array.isArray(content)) return [];
  const out: FxResourceLink[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const wrapper = item as Record<string, unknown>;
    if (wrapper.type !== "content") continue;
    const block = wrapper.content;
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type !== "resource_link") continue;
    if (typeof b.uri !== "string" || !b.uri.startsWith("file://")) continue;

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(new URL(b.uri).pathname);
    } catch {
      continue;
    }

    const mimeType = typeof b.mimeType === "string" && b.mimeType.trim().length > 0 ? b.mimeType.trim() : null;
    const size = typeof b.size === "number" && Number.isFinite(b.size) && b.size >= 0 ? b.size : null;
    out.push({ path: decodedPath, mimeType, size });
  }
  return out;
}

/** A chunk `mapFxUpdate` wants emitted — the pure equivalent of an `emit()`
 *  call, minus the dedup/settled-turn gating `emit` itself applies.
 *  `messageId` (fx ≥0.0.8, `agent_message_chunk`/`agent_thought_chunk` only
 *  — `agent_thought_chunk` carries none observed today) is consumed
 *  entirely internally by `FxTextCoalescer` to decide flush boundaries; it
 *  is never forwarded to `onChunk` (`emit`/`deliver` only ever read
 *  `stream`/`data`/`lineUuid` off a chunk) — `ChunkHandler`'s contract stays
 *  `(stream, data, lineUuid?)`. */
export interface FxChunk {
  stream: RunEventStream;
  data: string;
  lineUuid?: string;
  messageId?: string;
}

/** fx tags its human-facing context-budget diagnostics with this prefix
 *  (`[context] skill description "x" truncated: observed=… effective=1024
 *  bytes …; override with --context-limit skill_description_bytes=BYTES|off`,
 *  plus the project-instructions / skill-catalog / MCP siblings a binary
 *  `strings` scan shows) and — ACP having no diagnostic channel — ships them
 *  as the turn's first `agent_message_chunk`, one chunk with one line per
 *  warning. Observed live against 0.0.7 (2026-09-01); unchanged through 0.0.10
 *  (spike + source diff, 2026-09-08 and re-confirmed 2026-09-14). */
export const FX_CONTEXT_DIAGNOSTIC_PREFIX = "[context] ";

/** True when every non-blank line of `text` is one of fx's `[context] …`
 *  diagnostics — i.e. the whole chunk is a diagnostics block, not prose.
 *  Deliberately all-or-nothing: a model answer that merely *mentions* a
 *  `[context]` line, or a chunk that mixes prose with one, stays prose. */
export function isFxContextDiagnostic(text: string): boolean {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  return lines.length > 0 && lines.every((line) => line.trimStart().startsWith(FX_CONTEXT_DIAGNOSTIC_PREFIX));
}

/** The two streams whose chunks are token-level *deltas* of one logical
 *  message rather than whole events. */
type FxTextStream = "assistant" | "thinking";

/**
 * Folds fx's sub-message deltas back into whole messages. fx is the only
 * agetor driver that streams token-level deltas — claude's JSONL, codex's
 * `item.completed`, gemini's `message` and cursor's `assistant` events are
 * all message-level — and forwarding each delta as its own `assistant`
 * event persisted a ~400-char answer as 102 `run_events` rows that RunPanel
 * rendered as one bubble per delta ("This project", " is **Aget", "or** —
 * a", …). This buffers consecutive same-stream deltas and hands them back
 * as ONE chunk carrying the *first* delta's line uuid (unique per run, so
 * the `(run_id, line_uuid)` dedup index still holds).
 *
 * Message boundaries — where `push` flushes on its own: a delta on the
 * *other* text stream (assistant → thinking or back); a `messageId` change
 * (fx ≥0.0.8 — when BOTH the buffered chunk and the incoming one carry a
 * string `messageId` and they differ, see `prompt.zig:171-183`'s
 * regenerate-at-message-boundary rule; a 0.0.7 stream, which carries no
 * `messageId` at all, falls back to the stream-switch rule alone, same as
 * before this existed); and any non-text chunk (tool_use/tool_result/
 * status/…), which is delivered *after* the flushed text so wire order is
 * preserved. Boundaries that aren't chunks (an inbound
 * `session/request_permission`, settlement) call `flush` explicitly via
 * `flushText`.
 *
 * Pure and exported for the same reason `mapFxUpdate` is: unit-testable
 * without a child process (see fx-acp-mapper.test.ts).
 *
 * Asymmetry: the buffered `messageId` is captured from a message's FIRST
 * delta only (`push`, the `this.stream === null` branch below) — if that
 * first delta lacks an id but a later delta in the same message carries
 * one, the buffer stays id-less and `messageIdChanged` can never trip for
 * it. Unreachable against fx 0.0.8 (every `agent_message_chunk` delta
 * carries the id), and fails safe if it ever did happen: the deltas merge
 * into one bubble rather than being over-split into two.
 */
export class FxTextCoalescer {
  private stream: FxTextStream | null = null;
  private text = "";
  private lineUuid: string | undefined;
  private messageId: string | undefined;

  /** Feed one mapped chunk; returns the chunks now ready to deliver, in
   *  order (possibly none — a buffered delta returns `[]`). */
  push(chunk: FxChunk): FxChunk[] {
    if (chunk.stream === "assistant" || chunk.stream === "thinking") {
      const streamChanged = this.stream !== null && this.stream !== chunk.stream;
      const messageIdChanged =
        this.stream !== null &&
        typeof this.messageId === "string" &&
        typeof chunk.messageId === "string" &&
        this.messageId !== chunk.messageId;
      const out = streamChanged || messageIdChanged ? this.flush() : [];
      if (this.stream === null) {
        this.stream = chunk.stream;
        this.lineUuid = chunk.lineUuid;
        this.messageId = chunk.messageId;
      }
      this.text += chunk.data;
      return out;
    }
    return [...this.flush(), chunk];
  }

  /** Hand back the buffered message (if any) and reset. */
  flush(): FxChunk[] {
    if (this.stream === null) return [];
    const out: FxChunk = { stream: this.stream, data: this.text, lineUuid: this.lineUuid };
    this.stream = null;
    this.text = "";
    this.lineUuid = undefined;
    this.messageId = undefined;
    return [out];
  }

  /** Forget the buffered message without delivering it: the core let go of the agent, and the next driver saves
   *  the whole message under its own id (a cut-off row would be kept by INSERT OR IGNORE, F37). */
  drop(): void {
    this.stream = null;
    this.text = "";
    this.lineUuid = undefined;
    this.messageId = undefined;
  }

  /** True while a message is buffered and not yet flushed. */
  get pending(): boolean {
    return this.stream !== null;
  }
}

/** Context threaded through `mapFxUpdate` — `runId`/`nextSeq` are the
 *  existing seq/line_uuid plumbing (`nextSeq` stands in for the stateful
 *  `state.seq++` the inline version used; callers pass `() => state.seq++`
 *  to keep the sequence shared across a whole run). `lastTitle` is the one
 *  piece of genuine cross-call state `mapFxUpdate` needs: the last
 *  non-placeholder `session_info_update` title it emitted, read AND mutated
 *  by that branch to dedupe a repeated identical title. `mapFxUpdate` itself
 *  stays otherwise pure — a caller that wants the dedupe to actually work
 *  across a run's updates (rather than per-call) must pass the SAME ctx
 *  object to every `mapFxUpdate` call for that run, or otherwise carry
 *  `lastTitle` forward itself (see `dispatchSessionUpdate`, which does the
 *  latter against `FxSessionState.lastTitle`). The five recovery/review
 *  fields below mirror that same pattern one-for-one against
 *  `FxSessionState.lastRecoveryJson`/`replaying`/`replayedPaused`/
 *  `lastRecovery`/`reviewHeldWarned` — see those fields' doc comments on
 *  `FxSessionState` for what each one means; `dispatchSessionUpdate` reads
 *  all five off `state` into a fresh `ctx` before every `mapFxUpdate` call
 *  and writes all five back afterwards, exactly like `lastTitle`.
 *  `internalToolIds` is the set of `toolCallId`s whose `tool_call` was
 *  marked internal (fx ≥0.0.14, see `FxSessionState.internalToolIds`); the
 *  mapper creates it lazily when absent, and `dispatchSessionUpdate` passes
 *  the session's own set so it persists across calls by reference. */
export interface FxUpdateCtx {
  runId: string;
  nextSeq: () => number;
  lastTitle?: string;
  lastRecoveryJson?: string;
  replaying?: boolean;
  replayedPaused?: boolean;
  lastRecovery?: FxRecoveryPayload;
  reviewHeldWarned?: boolean;
  internalToolIds?: Set<string>;
  /** The row ids of a driver that follows the host log (`fx-events.ts`): with it, every id is a function of `seq`, the
   *  log record of `update`, and `nextSeq` is not used. Without it (the fake driver of `agents.ts`, the mapper tests)
   *  the legacy counter ids are used. */
  ids?: FxRowIds;
  /** The host log record `update` came from. With `ids`. */
  seq?: number;
}

/** The id of one row of `kind` the mapper makes: of the record with `ids`, else the counter's. */
function rowUuid(ctx: FxUpdateCtx, kind: FxRowKind): string {
  return ctx.ids ? ctx.ids.next(kind, ctx.seq ?? 0) : `fx:${ctx.runId}:${ctx.nextSeq()}`;
}

/** The id of a tool row: with `ids` it carries the run id (a tool call id repeats from turn to turn). */
function toolRowUuid(ctx: FxUpdateCtx, toolCallId: string, phase: "use" | "result" | "sent-files:use" | "sent-files:result"): string {
  return ctx.ids ? ctx.ids.tool(toolCallId, phase) : `fx:tool:${toolCallId}:${phase}`;
}

/** fx ≥0.0.14's host-facing tool identity, read from a `tool_call`'s
 *  `_meta.fx.toolCall` (`types.zig ToolCallMeta`: `{internal, mcp?{server,
 *  tool}}`; never sent on `tool_call_update`). `internal` is true only for
 *  a literal `true`; `mcp` only when both names are non-empty strings.
 *  Absent/malformed meta (fx ≤0.0.13) reads as `{internal: false}`. */
function fxToolCallMeta(update: Record<string, unknown>): {
  internal: boolean;
  mcp?: { server: string; tool: string };
} {
  const meta = update._meta;
  if (!meta || typeof meta !== "object") return { internal: false };
  const fx = (meta as Record<string, unknown>).fx;
  if (!fx || typeof fx !== "object") return { internal: false };
  const toolCall = (fx as Record<string, unknown>).toolCall;
  if (!toolCall || typeof toolCall !== "object") return { internal: false };
  const tc = toolCall as Record<string, unknown>;
  const internal = tc.internal === true;
  const mcpRaw = tc.mcp;
  if (mcpRaw && typeof mcpRaw === "object") {
    const { server, tool } = mcpRaw as Record<string, unknown>;
    if (typeof server === "string" && server.length > 0 && typeof tool === "string" && tool.length > 0) {
      return { internal, mcp: { server, tool } };
    }
  }
  return { internal };
}

/**
 * Pure `session/update` → chunk(s) mapper — mirrors `mapCodexEvent` /
 * `mapCursorEvent` / `mapGeminiEvent` being exported, side-effect-free
 * functions the fake-server driver tests don't need to spawn a child to
 * exercise.
 */
export function mapFxUpdate(update: Record<string, unknown>, ctx: FxUpdateCtx): FxChunk[] {
  const kind = update.sessionUpdate;
  switch (kind) {
    case "agent_message_chunk": {
      const text = extractText(update.content);
      if (!text) return [];
      // fx's context-budget diagnostics ride this same stream (see
      // FX_CONTEXT_DIAGNOSTIC_PREFIX) and would otherwise render as the
      // model's opening paragraph. Demote a diagnostics-only chunk to one
      // `status` line per warning; the seq counter still advances per line
      // so every line_uuid stays unique within the run. Diagnostic lines
      // never carry a `messageId` — they're not real assistant prose, and
      // `status`-stream chunks bypass the coalescer's messageId-flush logic
      // entirely (see FxTextCoalescer.push).
      if (isFxContextDiagnostic(text)) {
        return text
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== "")
          .map((line) => ({ stream: "status" as const, data: line, lineUuid: rowUuid(ctx, "status") }));
      }
      // messageId (fx ≥0.0.8) is stable across one logical message and
      // regenerated only at message-kind boundaries — threaded onto the
      // chunk so FxTextCoalescer can split back-to-back same-stream
      // messages it otherwise couldn't tell apart. Absent on 0.0.7 and
      // earlier; tolerated as undefined.
      const messageId = typeof update.messageId === "string" ? update.messageId : undefined;
      return [{ stream: "assistant", data: text, lineUuid: rowUuid(ctx, "assistant"), messageId }];
    }

    case "agent_thought_chunk": {
      const text = extractText(update.content);
      if (!text) return [];
      // No messageId observed on this variant to date (see the file
      // header) — read defensively the same way, in case fx starts sending
      // one; absence is tolerated identically to the assistant branch.
      const messageId = typeof update.messageId === "string" ? update.messageId : undefined;
      return [{ stream: "thinking", data: text, lineUuid: rowUuid(ctx, "thinking"), messageId }];
    }

    case "tool_call": {
      const id =
        typeof update.toolCallId === "string"
          ? update.toolCallId
          : // No real id to correlate a later tool_call_update against —
            // still worth emitting (a seq-based id renders fine on its
            // own), it just can never pair with a result (see the
            // tool_call_update branch).
            `seq${ctx.ids ? (ctx.seq ?? 0) : ctx.nextSeq()}`;
      const fxName = toolCallName(update);
      // fx's human-facing `title`, carried alongside `name` only when it
      // actually adds information: fx ≥0.0.8 puts the real tool id in
      // `name` (see toolCallName), so the title is a separate fact worth
      // keeping; on a pre-0.0.8 update with no `name` the fallback already
      // folds the title into the `title (kind)` name string, so carrying it
      // again would just render it twice.
      const hasRealName = typeof update.name === "string" && update.name.length > 0;
      const rawTitle = typeof update.title === "string" && update.title.length > 0 ? update.title : undefined;
      // fx ≥0.0.14 identity meta (see fxToolCallMeta). An MCP call is
      // labelled `server · tool` instead of fx's own flattened id
      // (`mcp_<server>_<tool>`). fx's human title still wins the `title`
      // slot — it is the more readable of the two and fx always sends one —
      // so fx's own name only moves into `title` when there is no title to
      // keep. `mcp` rides in the payload so renderers can tell the call is
      // an MCP one without parsing the label.
      const meta = fxToolCallMeta(update);
      const name = meta.mcp ? `${meta.mcp.server} · ${meta.mcp.tool}` : fxName;
      let title: string | undefined;
      if (meta.mcp) {
        const candidate = rawTitle ?? (hasRealName ? fxName : undefined);
        title = candidate && candidate !== name ? candidate : undefined;
      } else {
        title = hasRealName && rawTitle && rawTitle !== name ? rawTitle : undefined;
      }
      // `internal` is stamped only when true, so a pre-0.0.14 (or
      // non-internal) payload stays byte-identical to before. The id is
      // remembered so the matching `tool_call_update` — which never carries
      // the meta itself — can be stamped too.
      if (meta.internal) {
        ctx.internalToolIds ??= new Set();
        ctx.internalToolIds.add(id);
      }
      return [
        {
          stream: "tool_use",
          data: JSON.stringify({
            id,
            name,
            input: toolCallInput(update),
            serverSide: false,
            title,
            ...(meta.internal ? { internal: true } : {}),
            ...(meta.mcp ? { mcp: meta.mcp } : {}),
          }),
          lineUuid: toolRowUuid(ctx, id, "use"),
        },
      ];
    }

    case "tool_call_update": {
      const status = update.status;
      if (status !== "completed" && status !== "failed") return []; // pending/in_progress — ignore
      // Without a real toolCallId there is nothing to pair this result with
      // the tool_use it completes — minting an independent seq-based id here
      // would never match the use event's id (different seq counter state),
      // so drop the event rather than emit an unpairable orphan.
      if (typeof update.toolCallId !== "string") return [];
      const id = update.toolCallId;
      const resultContent = toolResultContent(update);
      const internal = ctx.internalToolIds?.has(id) === true;
      const chunks: FxChunk[] = [
        {
          stream: "tool_result",
          data: JSON.stringify({
            toolUseId: id,
            content: resultContent,
            isError: status === "failed",
            ...(internal ? { internal: true } : {}),
          }),
          lineUuid: toolRowUuid(ctx, id, "result"),
        },
      ];

      // ── Held-tool guidance ──
      // fx's hard-wired auto-mode reviewer can be unavailable on an account
      // (e.g. HTTP 403 for that tier — see `respondPermissionRequest`'s
      // "Live caveat" comment on `session/request_permission`), in which
      // case fx never escalates a permission request at all: it just holds
      // or denies the call and tells the MODEL why, as a JSON error object
      // riding the same content
      // this tool_result's `content` field above was just built from —
      // `{"error":{"type":"tool_review_held"|"tool_permission_denied",
      // "reason":"review_unavailable", …}}`. Surface that to the USER too,
      // once per run (`ctx.reviewHeldWarned`), so they know to switch modes
      // rather than watch every tool call silently fail. Any other error
      // shape/reason (a real permission denial, an unrelated tool failure)
      // emits nothing here — this is guidance for one specific, otherwise
      // silent failure mode, not a generic error reporter. fx ≥0.0.11 also
      // lets the reviewer model be chosen (`FX_REVIEW_MODEL`, or the
      // `review_model` setting), which the user can set through the
      // harness's env map — hence the second remedy in the line.
      if (!ctx.reviewHeldWarned) {
        const reviewError = fxToolReviewError(resultContent);
        if (
          reviewError &&
          (reviewError.type === "tool_review_held" || reviewError.type === "tool_permission_denied") &&
          reviewError.reason === "review_unavailable"
        ) {
          ctx.reviewHeldWarned = true;
          chunks.push({
            stream: "status",
            data:
              "⚠ fx held this tool call — its safety reviewer (auto mode) is unavailable on this account, so tools can't run. Switch this task's mode to Full access (or Ask) to let tools run, or set FX_REVIEW_MODEL to a reviewer model your account can reach (in the environment of an fx harness you add under Settings → Harnesses).",
            lineUuid: rowUuid(ctx, "status"),
          });
        }
      }

      // ── Dormant: `resource_link` → synthetic `SendUserFile` tool_use/result ──
      // fx 0.0.7's ACP implementation, source- and binary-string-verified
      // 2026-09-07, emits only `text`/`image` content blocks — never
      // `resource_link` — so this branch has no live fx traffic to exercise
      // it today. It's spec-correct scaffolding, the same bet as the `plan`
      // → `TodoWrite` and `usage_update` → status-chip mappings above: the
      // ACP schema lets a completed tool call's `content` carry
      // `{ type: "content", content: { type: "resource_link", uri, … } }`
      // items describing files the tool produced or delivered, and if a
      // future fx build (or another ACP-speaking harness this driver might
      // one day serve) starts sending them, agetor should render that
      // exactly like Claude's own `SendUserFile` tool — one shared
      // card/badge/CLI line (`src/shared/sent-files.ts`), not a bespoke
      // ACP-only surface. Only completed calls qualify (a failed call's
      // links, if any, describe files that were never actually delivered);
      // only `file://` URIs convert to a local path — `SendUserFile` is
      // inherently about local filesystem delivery. Emitted strictly AFTER
      // the real tool_result above so wire order is preserved (the tool's
      // own result renders before the derived "files sent" pair).
      if (status === "completed" && Array.isArray(update.content)) {
        const links = extractFxResourceLinks(update.content);
        if (links.length > 0) {
          const sentFilesId = `${id}:sent-files`;
          const title = typeof update.title === "string" ? update.title.trim() : "";
          const input: Record<string, unknown> = { files: links.map((l) => l.path), status: "normal" };
          if (title.length > 0) input.caption = title;
          chunks.push({
            stream: "tool_use",
            data: JSON.stringify({ id: sentFilesId, name: SENT_FILES_TOOL_NAME, input, serverSide: false }),
            lineUuid: toolRowUuid(ctx, id, "sent-files:use"),
          });

          const n = links.length;
          chunks.push({
            stream: "tool_result",
            data: JSON.stringify({
              toolUseId: sentFilesId,
              content: `${n} file${n === 1 ? "" : "s"} delivered to user.`,
              isError: false,
              attachments: links.map((l) => ({
                path: l.path,
                size: l.size,
                isImage: l.mimeType !== null ? l.mimeType.startsWith("image/") : isImagePath(l.path),
                mediaType: l.mimeType,
              })),
            }),
            lineUuid: toolRowUuid(ctx, id, "sent-files:result"),
          });
        }
      }

      return chunks;
    }

    case "plan": {
      // Full snapshot semantics (ACP: "client replaces the entire plan with
      // each update") — mirrors legacy TodoWrite exactly, so this rides the
      // existing TODO tracker (shared/todo-progress.ts) with zero new UI.
      // A non-array `entries` is malformed — ignore the whole update rather
      // than emit a bogus empty list (which would read as an explicit
      // clear, a different thing). An actual empty array IS a valid
      // explicit clear and must still emit.
      const rawEntries = (update as { entries?: unknown }).entries;
      if (!Array.isArray(rawEntries)) return [];
      const todos: Array<{ content: string; status: "pending" | "in_progress" | "completed" }> = [];
      for (const raw of rawEntries) {
        // Individual malformed entries are dropped, not fatal to the rest
        // of the snapshot — mirrors coerceTodoItem's per-item tolerance in
        // shared/todo-progress.ts (which also re-coerces this same payload
        // downstream, so this is belt-and-suspenders, not the only guard).
        if (raw == null || typeof raw !== "object") continue;
        const r = raw as Record<string, unknown>;
        if (typeof r.content !== "string" || r.content.trim() === "") continue;
        const status =
          r.status === "pending" || r.status === "in_progress" || r.status === "completed" ? r.status : "pending";
        // `priority` is intentionally dropped — the TODO tracker has no
        // priority concept (recorded as a known reduction in the plan doc).
        todos.push({ content: r.content, status });
      }
      return [
        {
          stream: "tool_use",
          data: JSON.stringify({ id: "fx-plan", name: "TodoWrite", input: { todos }, serverSide: false }),
          lineUuid: rowUuid(ctx, "tool_use"),
        },
      ];
    }

    case "usage_update": {
      const used = (update as { used?: unknown }).used;
      const size = (update as { size?: unknown }).size;
      // Missing/non-numeric used|size is malformed — ignore silently rather
      // than emit a chip with holes in it.
      if (typeof used !== "number" || typeof size !== "number") return [];
      // `cost` is gone from the wire on fx 0.0.14 (`writeUsageUpdate(used,
      // size)`); still read when present for 0.0.8–0.0.13 binaries.
      const rawCost = (update as { cost?: unknown }).cost;
      let cost: { amount: number; currency: string } | undefined;
      if (rawCost != null && typeof rawCost === "object") {
        const c = rawCost as Record<string, unknown>;
        if (typeof c.amount === "number" && typeof c.currency === "string") {
          cost = { amount: c.amount, currency: c.currency };
        }
        // A malformed cost object is dropped on its own — used/size still
        // emit rather than losing the whole update over an optional field.
      }
      return [
        {
          stream: "status",
          data: FX_USAGE_STATUS_PREFIX + JSON.stringify({ used, size, ...(cost ? { cost } : {}) }),
          lineUuid: rowUuid(ctx, "status"),
        },
      ];
    }

    case "session_info_update": {
      // Two independent facts can ride this one update kind — fx's retry
      // -progress channel (`_meta.fx.modelResponseRecovery`, live since
      // 0.0.7) and the `{title, updatedAt}` session-title shape (fx ≥0.0.8,
      // see the file header) — checked and emitted separately below, in
      // that order, so an update carrying both (or either alone) is handled
      // the same way regardless of which fields are present.
      const chunks: FxChunk[] = [];

      // ── Recovery channel ──
      // `parseFxRecoveryMeta` returns `undefined` when this update carries
      // no `_meta.fx.modelResponseRecovery` key at all (most updates —
      // nothing to do here), or a payload (possibly `{state:"cleared"}` for
      // the wire's explicit `null`) when it does. Dedup against the last
      // payload JSON emitted THIS turn (`ctx.lastRecoveryJson`, mirroring
      // `ctx.lastTitle`'s dedupe) — an identical consecutive payload emits
      // nothing at all, not even a repeated sentinel.
      const recovery = parseFxRecoveryMeta(update);
      if (recovery != null) {
        // Dedupe key is computed from the PLAIN payload — never including
        // the `replayed` marker below — so a live payload that happens to
        // be byte-identical to the last replayed one still dedupes/resets
        // exactly per finding #2 (reset at replay close) rather than being
        // treated as distinct merely because one carries the marker and the
        // other doesn't.
        const recoveryJson = JSON.stringify(recovery);
        if (recoveryJson !== ctx.lastRecoveryJson) {
          ctx.lastRecoveryJson = recoveryJson;
          // Finding #8: while replaying (`session/resume` replaying prior
          // history onto a NEW run — see below), stamp the EMITTED sentinel
          // body with `replayed: true` so downstream progress renderers
          // (RunPanel's live notice, `agetor logs`, the TUI) can tell a
          // replayed "attempt N/M" from a live one — replayed history is
          // persisted onto this run's own event stream, so without a marker
          // it would read as fresh progress. A live (non-replayed) sentinel
          // carries no such field at all (not even `replayed: false`).
          const emittedPayload: FxRecoveryPayload & { replayed?: boolean } = ctx.replaying
            ? { ...recovery, replayed: true }
            : recovery;
          chunks.push({
            stream: "status",
            data: FX_RECOVERY_STATUS_PREFIX + JSON.stringify(emittedPayload),
            lineUuid: rowUuid(ctx, "status"),
          });
          if (ctx.replaying) {
            // session/resume replaying this session's prior history onto a
            // NEW run — the sentinel above still lands (so this run's live
            // state derivation is correct), but the terminal summary line
            // below is suppressed: it already reached the transcript on the
            // run where the pause/recovery actually happened. A replayed
            // `paused` update specifically also flags `replayedPaused`, read
            // by `runFxTurn` right before it sends a normal follow-up prompt
            // (see the file header + `FxSessionState.replayedPaused`).
            if (recovery.state === "paused") ctx.replayedPaused = true;
          } else {
            // A live (non-replayed) update — record it for the `refused`/
            // `refusal` stopReason branch to enrich its status line when
            // THIS run is the one that paused, and emit the persisted,
            // terminal-transition-only summary line (paused/failed/recovered
            // — `fxRecoverySummaryLine` returns `null` for `active`/
            // `cleared`, nothing final to say yet). fx 0.0.14's terminal
            // `failed` state rides this same path: it is not resumable, so
            // the line is all the transcript gets, and the dedupe above keeps
            // it to exactly one per transition.
            ctx.lastRecovery = recovery;
            const summary = fxRecoverySummaryLine(recovery);
            if (summary !== null) {
              chunks.push({ stream: "status", data: summary, lineUuid: rowUuid(ctx, "status") });
            }
          }
        }
      }

      // ── Session title ──
      // {title, updatedAt} (fx ≥0.0.8), fired at lifecycle points and after
      // every turn — see the file header. Normalize before every check:
      // collapse all whitespace (newlines/tabs/repeated spaces) to a single
      // space, trim, then bound at FX_SESSION_TITLE_MAX_LEN — fx session
      // titles are model-generated text with no length guarantee, mirroring
      // extractFxProviderValue's 64-char provider-value bound below. The
      // placeholder/dedupe checks run against the NORMALIZED title: fx's own
      // placeholder ("Untitled session"), a recovery-only update (no
      // `title` field at all — the two facts above are independent, and an
      // update can carry the recovery meta without ever carrying a title),
      // and a title that normalizes to empty all carry no usable TITLE and
      // so contribute nothing here (though the update may still have
      // emitted a recovery chunk above); a repeat of the same normalized
      // title already emitted this turn (via `ctx.lastTitle`, mutated
      // below) is deduped rather than re-emitted.
      const rawTitle = (update as { title?: unknown }).title;
      if (typeof rawTitle === "string" && rawTitle.length > 0) {
        const title = rawTitle.replace(/\s+/g, " ").trim().slice(0, FX_SESSION_TITLE_MAX_LEN);
        if (title && title !== "Untitled session" && title !== ctx.lastTitle) {
          ctx.lastTitle = title;
          chunks.push({
            stream: "status",
            data: FX_SESSION_TITLE_STATUS_PREFIX + title,
            lineUuid: rowUuid(ctx, "status"),
          });
        }
      }

      return chunks;
    }

    case "notice": {
      // fx ≥0.0.14 ACP v1 Session Notice (`types.zig writeNotice`:
      // `{severity, title}`), sent only because `initialize` advertises
      // `clientCapabilities.session.notices`. Shown to the user, never part
      // of the session history — one status line, flagged `⚠` for
      // warning/error severities. Older fx sends the same facts as
      // `[context] …` agent text instead (see `agent_message_chunk` above).
      const rawTitle = (update as { title?: unknown }).title;
      if (typeof rawTitle !== "string") return [];
      const title = rawTitle.trim();
      if (!title) return [];
      const severity = (update as { severity?: unknown }).severity;
      const prefix = severity === "warning" || severity === "error" ? "⚠ " : "";
      return [{ stream: "status", data: `${prefix}fx: ${title}`, lineUuid: rowUuid(ctx, "status") }];
    }

    case "user_message_chunk":
      // Silent on purpose: fx echoes user text here when it replays history
      // and (0.0.13+) when it delivers a steered message (`_meta.fx
      // .steering`). Agetor already wrote its own `user` event at send time,
      // so forwarding these would duplicate every user bubble.
      return [];

    default:
      // current_mode_update, available_commands_update,
      // config_option_update, and any future variant — silent forward-compat
      // (v1 scope).
      return [];
  }
}

/** `dispatchSessionUpdate` is the stateful adapter around the pure
 *  `mapFxUpdate`: it supplies `ctx` from the session's own state (the row ids
 *  of the host log record `seq` the update came from, plus `lastTitle`, read
 *  from and written back to `state.lastTitle` so the `session_info_update`
 *  dedupe persists across calls — see `FxSessionState.lastTitle`) and routes
 *  every resulting chunk through `emit` (dedup + settled-turn gating), same as
 *  before the extraction. */
function dispatchSessionUpdate(state: FxSessionState, update: Record<string, unknown>, seq: number): void {
  const ctx: FxUpdateCtx = {
    runId: state.runId,
    // Every id comes from `ids` and the record: there is no counter shared across the run.
    nextSeq: () => seq,
    ids: state.ids,
    seq,
    lastTitle: state.lastTitle,
    lastRecoveryJson: state.lastRecoveryJson,
    replaying: state.replaying,
    replayedPaused: state.replayedPaused,
    lastRecovery: state.lastRecovery,
    reviewHeldWarned: state.reviewHeldWarned,
    internalToolIds: state.internalToolIds,
  };
  for (const c of mapFxUpdate(update, ctx)) {
    emit(state, c.stream, c.data, c.lineUuid, c.messageId);
  }
  state.lastTitle = ctx.lastTitle;
  state.lastRecoveryJson = ctx.lastRecoveryJson;
  state.replaying = ctx.replaying;
  state.replayedPaused = ctx.replayedPaused;
  state.lastRecovery = ctx.lastRecovery;
  state.reviewHeldWarned = ctx.reviewHeldWarned;
  if (ctx.internalToolIds) state.internalToolIds = ctx.internalToolIds;
}

/* ────────────────────────────────────────────────────────────────────────── *
 * The end of the agent's output.
 * ────────────────────────────────────────────────────────────────────────── */

/** The agent's stdout ended (EOF, or the host's `exit`/`fail` record). A turn whose prompt already has its reply ends
 *  here, steers still unanswered counting as dropped. Any other turn died: that is decided a macrotask later, when
 *  every line has been dispatched and every continuation has run, which is the order a replay has too. */
function onStdoutEnd(state: FxSessionState): void {
  if (state.detached) return;
  state.ended = true;
  if (state.promptReply && !state.concluded && !state.resolved) {
    state.rowSeq = state.curSeq;
    concludeTurn(state);
  }
  setTimeout(() => {
    if (state.resolved || state.detached) return;
    state.rowSeq = state.curSeq;
    const tail = state.stderrRing.length > 0 ? `\n${state.stderrRing.join("\n")}` : "";
    failTurn(state, `${SESSION_DIED_STATUS_PREFIX}fx process exited unexpectedly${tail}`);
  }, 0);
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Turn settlement.
 * ────────────────────────────────────────────────────────────────────────── */

/**
 * Settle the turn, exactly once. This is also where the child process gets
 * torn down on the SUCCESS path: fx's "one session per connection" model
 * (see file header) means each `spawnFxViaAcp` call is a one-shot process
 * for exactly one turn — nothing reuses this connection afterwards (a
 * follow-up turn spawns an entirely new process with `resumeSessionId`
 * set), so leaving the process alive past settlement would leak it. The
 * failure paths already call `killProc` themselves before reaching here
 * (so the process is dead before the failure status chunk is even
 * observable); calling it again here is a no-op there via `killRequested`.
 * Over a host the kill is the host's `stop`. A core that let go of the
 * transport settles nothing: the run is the next core's.
 */
function settleFx(state: FxSessionState, code: number): void {
  if (state.resolved || state.detached) return;
  // Last chance for buffered prose: an `end_turn` (or a cancel, or a death)
  // arrives with the message's trailing deltas still in the coalescer,
  // since nothing after them ever forced a flush. Wrapped because a
  // throwing `onChunk` (e.g. `appendEvent` against a since-deleted run)
  // must never keep the process alive or the session registered.
  try {
    flushText(state);
  } catch {
    /* settlement proceeds regardless */
  }
  // Teardown paths (death, a cancel that timed out, dropFxSession) reach
  // here without the prompt reply's own conclusion: every steer still
  // unreported counts as dropped and is handed back now, before
  // `resolveDone`, so the caller has it queued by the time `done` resolves.
  // A no-op on the normal path, which already reported them all.
  state.promptInFlight = false;
  try {
    reportSteerOutcomes(state);
  } catch {
    /* settlement proceeds regardless */
  }
  state.resolved = true;
  state.settledInReplay = state.transport.replaying || state.rowSeq <= state.lastReplaySeq;
  if (state.graceTimer) clearTimeout(state.graceTimer);
  // Identity-checked: a cross-kind agent switch or a fresh turn on the same
  // task can already have replaced this taskId's map entry with a newer
  // state by the time this (older) state settles — an unconditional delete
  // would unregister the wrong (still-live) session.
  if (fxSessions.get(state.taskId) === state) fxSessions.delete(state.taskId);
  liveDirectTransports.delete(state.transport);
  killProc(state);
  // Sweep any still-open fx_permission card so it never outlives the
  // driver — process death mid-card (the most common way settleFx runs
  // without ever going through cancelFxTurn's drain loop) would otherwise
  // leak a registry entry the UI keeps showing a card for forever (see
  // header: Settlement invariant).
  for (const cardId of state.cardIdByRequestId.values()) {
    answerFxPermission(cardId, { cancelled: true });
  }
  state.cardIdByRequestId.clear();
  const settled = new Error("fx session settled");
  for (const pending of [...state.pending.values()]) pending.reject(settled);
  abandonHandshake(state);
  state.resolveDone(code);
}

/** Emit a status chunk then settle failed, but only once — every failure
 *  path in this file funnels through here so a timeout/death/protocol-error
 *  race can't double-fire. `settleFx` itself terminates the process. */
function failTurn(state: FxSessionState, message: string): void {
  if (state.resolved || state.detached) return;
  emitStatus(state, message);
  settleFx(state, 1);
}

function killProc(state: FxSessionState): void {
  if (state.killRequested) return;
  state.killRequested = true;
  try { state.transport.kill("SIGTERM"); } catch { /* already gone */ }
  // A host does its own TERM and KILL after its `stop`; a direct child is ours to finish.
  if (state.transport.kind !== "direct") return;
  const timer = setTimeout(() => {
    try { state.transport.kill("SIGKILL"); } catch { /* already gone */ }
  }, KILL_GRACE_MS);
  state.transport.exited.then(() => clearTimeout(timer)).catch(() => clearTimeout(timer));
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Steering (fx ≥0.0.13) — see the file header's steering facts.
 * ────────────────────────────────────────────────────────────────────────── */

/** `initialize.result.agentCapabilities.mcpCapabilities.http === true`. */
function fxHttpMcpCapable(initResult: unknown): boolean {
  const caps = (initResult as { agentCapabilities?: { mcpCapabilities?: { http?: unknown } } } | null | undefined)
    ?.agentCapabilities;
  return caps?.mcpCapabilities?.http === true;
}

/** `initialize.result.agentCapabilities._meta.fx.steering === true`. */
function fxSteeringCapable(initResult: unknown): boolean {
  const caps = (initResult as { agentCapabilities?: { _meta?: { fx?: { steering?: unknown } } } } | null | undefined)
    ?.agentCapabilities;
  return caps?._meta?.fx?.steering === true;
}

/**
 * Fold `line` into the turn that is still running. Returns true only when
 * the steer RPC was actually sent; false — with no side effects — when the
 * turn is settling or stopping, fx didn't advertise steering, the main
 * `session/prompt` isn't in flight yet (still in the handshake) or any
 * more, there is no session id, or the text is empty or over fx's 64 KiB
 * limit. A false answer means the caller queues the line as a new turn.
 * Over a host a steer must name its message (`msg`, the `queued_inputs`
 * id): the host records it with the line, and a replay sends the steer
 * again through this function with the text of that message. A steer with
 * no `msg` is declined (the caller queues it), since no replay could
 * reproduce it.
 *
 * The steer RPC has no timeout: fx defers its reply until the turn ends.
 * Its outcome is read from the reply line (`onSteerReply`) and collected
 * when the turn concludes; a steer fx didn't deliver goes back through
 * `onSteerDropped`.
 *
 * Accepted risk: a steer that lands after fx's turn stopped taking input is
 * started by fx itself as the next turn in the same process. Its reply is a
 * plain `{stopReason}` that won't arrive within the settle grace, so agetor
 * reports it dropped, re-queues its text, and kills the child — tearing
 * down that in-process turn. The model may see a few seconds of duplicate
 * work; the message is never lost.
 */
function steerFx(state: FxSessionState, line: string, msg?: string, fromLog = false): boolean {
  if (state.resolved || state.detached || state.killRequested || state.cancelRequested) return false;
  if (!state.steeringSupported || !state.promptInFlight || !state.sessionId) return false;
  if (line.length === 0 || Buffer.byteLength(line, "utf8") > STEER_MAX_BYTES) return false;
  // During a replay the request ids are those of the steers already recorded in the log: a steer the user sends then would
  // take one of them (the user's message lost, the old steer reaching fx twice). It waits in the queue, like Antigravity's
  // (S27). The steer the replay itself makes from the log (`fromLog`) is the one that owns its id.
  if (state.transport.kind === "host" && (msg === undefined || (state.transport.replaying && !fromLog))) return false;
  const id = writeRequest(
    state,
    "session/prompt",
    {
      sessionId: state.sessionId,
      prompt: [{ type: "text", text: line }],
      _meta: { fx: { steer: true } },
    },
    msg !== undefined ? { msg } : undefined,
  );
  state.pendingSteers.set(id, { text: line, ...(msg !== undefined ? { msg } : {}) });
  return true;
}

/** A steer's deferred reply, read where it is read (`handleLine`). `absorbed` is the only outcome that keeps the
 *  text; an error (-32600 "not delivered because the turn ended first", -32602 size limit, the main turn's own
 *  error echoed to every steer) or any other reply is a drop, and never the turn's failure. */
function onSteerReply(state: FxSessionState, entry: PendingSteer, msg: AcpEnvelope): void {
  entry.settled =
    !msg.error && (msg.result as { _meta?: { fx?: { steering?: unknown } } } | null | undefined)?._meta?.fx?.steering === "absorbed"
      ? "absorbed"
      : "dropped";
  if (state.promptReply && allSteersSettled(state)) concludeTurn(state);
}

function allSteersSettled(state: FxSessionState): boolean {
  for (const entry of state.pendingSteers.values()) if (entry.settled === undefined) return false;
  return true;
}

/** Report every pending steer exactly once (the entry is deleted as it is
 *  reported): an absorbed one is done; anything else — dropped, errored, or
 *  still unanswered — is handed back via `onSteerDropped`, and gets one
 *  `FX_STEER_DROPPED_STATUS` line only when the caller reports it queued the
 *  text (a teardown discards it, and the line would promise a turn that never
 *  comes). Synchronous, so `settleFx` can call it right before
 *  `resolveDone`. While a replay runs the call says so (`replayed`): the
 *  caller has seen this steer before, and queues its text once. */
function reportSteerOutcomes(state: FxSessionState): void {
  for (const [id, entry] of Array.from(state.pendingSteers)) {
    state.pendingSteers.delete(id);
    if (entry.settled === "absorbed") continue;
    let queued = false;
    try {
      queued = state.onSteerDropped?.(entry.text, { ...(entry.msg !== undefined ? { msg: entry.msg } : {}), replayed: state.transport.replaying }) === true;
    } catch {
      /* the caller's queue failing must not stop settlement */
    }
    if (queued) emitStatus(state, FX_STEER_DROPPED_STATUS);
  }
}

/** Wait for the turn to settle, or `timeoutMs` to elapse — whichever comes
 *  first. Races `state.done` (resolved the instant `settleFx` runs, via
 *  `resolveDone`) against a timer, rather than polling `state.resolved` on
 *  an interval. The timer handle is hoisted so it can be cleared once the
 *  race settles — otherwise a turn that resolves before `timeoutMs` elapses
 *  leaves a live timer behind for the remainder of the timeout window. */
async function waitUntilResolved(state: FxSessionState, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  await Promise.race([state.done, timeout]);
  clearTimeout(timer!);
}

/**
 * Interrupt an in-flight fx turn: notify fx via `session/cancel`, answer any
 * pending inbound permission request as `cancelled` so fx isn't stuck
 * waiting on us, give the pending `session/prompt` a few seconds to resolve
 * with `stopReason: "cancelled"` on its own, then force-kill if it hasn't.
 * The wait starts when sending is on: a replay of a Stop walks the records
 * that followed it, and what they say ends the turn.
 */
async function cancelFxTurn(state: FxSessionState): Promise<void> {
  if (state.resolved || state.detached || state.cancelRequested) return;
  state.cancelRequested = true;
  if (state.sessionId) sendNotification(state, "session/cancel", { sessionId: state.sessionId });
  // Drain every still-open carded (ask/auto) permission request through the
  // registry (see header: Settlement invariant) — a non-carded (yolo/
  // unknown) request answers synchronously with no await in between, so it
  // can never still be pending by the time this runs; `cardIdByRequestId`
  // alone is a complete picture. Snapshot to an array first since the map
  // isn't mutated inline here — that happens in respondPermissionRequest
  // once its await resolves.
  for (const cardId of Array.from(state.cardIdByRequestId.values())) {
    answerFxPermission(cardId, { cancelled: true });
  }

  await new Promise<void>((resolve) => state.transport.onLive(resolve));
  if (state.resolved || state.detached) return;
  await waitUntilResolved(state, CANCEL_WAIT_MS);
  if (!state.resolved && !state.detached) {
    killProc(state);
    // The orchestrator derives cancelled-vs-failed from its own
    // `handle.cancelled` flag — the code passed here is immaterial to the
    // recorded run status.
    state.rowSeq = state.curSeq;
    settleFx(state, 1);
  }
}

/* ────────────────────────────────────────────────────────────────────────── *
 * The ACP conversation itself: handshake → (new | resume | load) → prompt.
 * ────────────────────────────────────────────────────────────────────────── */

/** Pull the active provider id out of a `session/new`/`session/resume`/
 *  `session/load` result's `configOptions` array (0.0.5+, additive — see
 *  the file header's "Facts verified against fx 0.0.5 through 0.0.10"
 *  section). Pure and exported for the same reason `mapFxUpdate` is: unit-testable
 *  against a raw result object without spawning a child. Tolerates a
 *  missing/non-array `configOptions` (0.0.4 binaries, or a response that
 *  omits it) and any entry shape ACP's schema doesn't guarantee — returns
 *  `null` rather than throwing. */
export function extractFxProviderValue(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const configOptions = (result as { configOptions?: unknown }).configOptions;
  if (!Array.isArray(configOptions)) return null;
  for (const entry of configOptions) {
    if (!entry || typeof entry !== "object") continue;
    const id = (entry as { id?: unknown }).id;
    const currentValue = (entry as { currentValue?: unknown }).currentValue;
    // Bounded: this string rides straight into a run-row chip with no
    // truncation of its own — an absurdly long value (bug, or a hostile/
    // misbehaving fx binary) would blow out the chip's layout, so anything
    // over 64 chars is treated the same as absent.
    if (
      id === "provider" &&
      typeof currentValue === "string" &&
      currentValue.length > 0 &&
      currentValue.length <= 64
    ) {
      return currentValue;
    }
  }
  return null;
}

/** Pull the `id: "effort"` entry out of a `session/new`/`session/resume`/
 *  `session/load` result's `configOptions` array (fx ≥0.0.9, additive — see
 *  the file header's "Facts new in fx 0.0.9" section). Returns `null` when
 *  `configOptions` isn't an array, or carries no entry whose `id` is
 *  `"effort"` — the case on a 0.0.8 binary, and on any binary when the
 *  active model doesn't advertise efforts at all. A present entry with an
 *  empty `values` array (an `effort` id with nothing actually offered) is
 *  returned as `{current, values: []}`, NOT folded into the `null` case
 *  here — `applyFxEffort` is the one that treats the two as equivalent
 *  ("option absent"), so a caller that wants to tell "no entry at all" from
 *  "entry present but empty" apart can still do so. Pure and exported so the
 *  fake-ACP-server driver
 *  tests can exercise it without spawning a child; tolerates every
 *  malformed shape without throwing: a non-string `currentValue` reads as
 *  `null`, a missing/non-array `options` reads as `values: []`, and a
 *  non-string option `value` is skipped rather than included. */
export function parseFxEffortOption(configOptions: unknown): { current: string | null; values: string[] } | null {
  if (!Array.isArray(configOptions)) return null;
  const entry = configOptions.find(
    (o) => o && typeof o === "object" && (o as { id?: unknown }).id === "effort",
  ) as { currentValue?: unknown; options?: unknown } | undefined;
  if (!entry) return null;
  const rawOptions = Array.isArray(entry.options) ? entry.options : [];
  const values = rawOptions
    .map((o: unknown) => (o && typeof o === "object" ? (o as { value?: unknown }).value : undefined))
    .filter((v: unknown): v is string => typeof v === "string");
  const current = typeof entry.currentValue === "string" ? entry.currentValue : null;
  return { current, values };
}

/** Best-effort application of the task's stored reasoning effort to the
 *  active fx session — never throws and never fails the turn; every failure
 *  path degrades to a visible status breadcrumb instead. Called from
 *  `runFxTurn` right after `session/new` resolves, and again after a
 *  successful `session/resume` or `session/load` (all three results carry
 *  `configOptions` — see the file header's "Facts new in fx 0.0.9"
 *  section), always BEFORE `session/prompt` is sent.
 *
 *  `opts.effort` is agetor's stored effort id
 *  (`low|medium|high|xhigh|max|none|auto`) or `null`/`undefined`, meaning
 *  "the task has no effort set — don't touch fx's session at all" (silent
 *  return). `opts.model` is used only to name the model in a breadcrumb;
 *  falls back to a generic phrase when absent.
 *
 *  Decision table (see docs/plans/fx-0.0.10-compat.md §3.3):
 *    - `effort` null                                  → silent, no RPC.
 *    - `configOptions` carries no `effort` entry, OR
 *      carries one with an empty `values` list
 *      ("option absent" — the two are treated the same,
 *      see `parseFxEffortOption`'s doc) AND
 *      `effort !== "auto"`                             → status breadcrumb,
 *                                                          no RPC.
 *    - "option absent" (as above) AND
 *      `effort === "auto"`                             → silent (fx's own
 *                                                          default needs no
 *                                                          nudge when the
 *                                                          model can't even
 *                                                          set one — this
 *                                                          also covers a
 *                                                          present-but-empty
 *                                                          entry, not just a
 *                                                          missing one).
 *    - entry present, non-empty, but doesn't list `effort` → status
 *                                                          breadcrumb naming
 *                                                          the offered
 *                                                          values, no RPC.
 *    - entry present, lists `effort`,
 *      `currentValue === effort` already                → silent, no RPC.
 *    - entry present, lists `effort`, differs            → `session/
 *                                                          set_config_option`;
 *                                                          success is silent,
 *                                                          any error (RPC,
 *                                                          timeout, other)
 *                                                          degrades to a
 *                                                          status breadcrumb
 *                                                          carrying fx's own
 *                                                          message. */
async function applyFxEffort(
  state: FxSessionState,
  sessionResult: unknown,
  opts: { effort?: string | null; model?: string },
): Promise<void> {
  const effort = opts.effort ?? null;
  if (effort === null) return;
  const modelLabel = opts.model ?? "the active model";
  const parsed = parseFxEffortOption(
    (sessionResult as { configOptions?: unknown } | undefined)?.configOptions,
  );
  // A missing `effort` entry and a present-but-empty one (`values: []`,
  // e.g. `auto` is the only thing fx would ever offer to begin with) are
  // both "the model exposes no reasoning-effort setting" — neither has a
  // concrete value for `effort` to match against or set, so both take the
  // same silent-for-auto / breadcrumb-otherwise path (see the decision
  // table above and Phase 5 review: this used to send an empty-`values`
  // entry into the "isn't offered (offers: )" breadcrumb below instead,
  // which is wrong even for `effort === "auto"`).
  if (parsed === null || parsed.values.length === 0) {
    if (effort === "auto") return;
    emitStatus(state, `fx: ${modelLabel} exposes no reasoning-effort setting — running at fx's default`);
    return;
  }
  if (!parsed.values.includes(effort)) {
    emitStatus(
      state,
      `fx: effort ${effort} isn't offered for ${modelLabel} (offers: ${parsed.values.join(", ")}) — running at fx's default`,
    );
    return;
  }
  if (parsed.current === effort) return;
  try {
    await call(state, "session/set_config_option", {
      sessionId: state.sessionId,
      configId: "effort",
      value: effort,
    });
    if (state.resolved) return;
    // success — silent, nothing to emit.
  } catch (err) {
    if (state.resolved) return;
    const message = err instanceof RpcError ? (err.rawMessage ?? err.message) : String(err);
    emitStatus(state, `fx: couldn't set effort ${effort} — ${message} — running at fx's default`);
  }
}

/** The "speed tier isn't offered" breadcrumb `applyFxSpeed` emits when the
 *  task asks for a lane the active model's `configOptions` don't carry.
 *  Exported so the fake-driver seam in `agents.ts` and the tests produce the
 *  exact same text. */
export function fxSpeedNotOfferedLine(tier: "fast" | "ultrafast", model: string): string {
  return `fx: ${fxSpeedTierLabel(tier)} isn't offered for ${model} — running without it`;
}

function fxSpeedTierLabel(tier: "fast" | "ultrafast"): string {
  return tier === "fast" ? "Fast" : "Ultrafast";
}

/** Pull the `{id: tier}` speed entry (fx ≥0.0.13 `fast`, ≥0.0.14
 *  `ultrafast` — `sessions.zig writeFastConfigOption`/
 *  `writeUltrafastConfigOption`, `type:"select"`, `currentValue` `"true"`/
 *  `"false"`) out of a `configOptions` array. `null` when the array or the
 *  entry is absent — fx only lists an entry for a model that has that
 *  lane. A present entry with a non-string `currentValue` reads as
 *  `current: null` (unknown), which `applyFxSpeed` always re-sets. */
export function parseFxSpeedOption(
  configOptions: unknown,
  tier: "fast" | "ultrafast",
): { current: string | null } | null {
  if (!Array.isArray(configOptions)) return null;
  const entry = configOptions.find(
    (o) => o && typeof o === "object" && (o as { id?: unknown }).id === tier,
  ) as { currentValue?: unknown } | undefined;
  if (!entry) return null;
  return { current: typeof entry.currentValue === "string" ? entry.currentValue : null };
}

/** Best-effort application of the task's stored speed tier to the active fx
 *  session — the same posture as `applyFxEffort`: never throws, never fails
 *  the turn, every failure degrades to a visible status breadcrumb. Called
 *  right after `applyFxEffort` at each of the three handshake points
 *  (`session/new`, a successful `session/resume`, the `session/load`
 *  fallback — only one of which runs per turn, so each breadcrumb is
 *  emitted at most once per turn).
 *
 *  `opts.speed` `null`/`undefined` → silent, no RPC (the caller has no
 *  speed to reconcile). Otherwise the two lanes are driven to
 *  `ultrafast := speed === "ultrafast"` FIRST, then `fast := speed ===
 *  "fast"`: fx makes the lanes exclusive (setting one clears the other,
 *  `server.zig applyActiveSessionFast`/`…Ultrafast`), and every
 *  `set_config_option` reply carries the full refreshed `configOptions`, so
 *  after each set the current values are re-read from that reply — e.g.
 *  turning ultrafast on already turned fast off, and no second RPC follows.
 *
 *  Per lane:
 *    - entry absent, lane wanted   → `fxSpeedNotOfferedLine` breadcrumb.
 *    - entry absent, lane unwanted → silent (nothing to turn off).
 *    - entry present, `currentValue` already the wanted `"true"`/`"false"`
 *                                  → silent, no RPC.
 *    - entry present, differs      → `session/set_config_option {configId,
 *                                    value: "true"|"false"}`; success is
 *                                    silent; an error turning a lane ON
 *                                    reads `fx: couldn't set <Tier> — <fx
 *                                    message> — running without it`, and an
 *                                    error turning one OFF (the session
 *                                    keeps the lane, so "running without
 *                                    it" would be false) reads `fx: couldn't
 *                                    turn off <Tier> — <fx message>`. */
async function applyFxSpeed(
  state: FxSessionState,
  sessionResult: unknown,
  opts: { speed?: Speed | null; model?: string },
): Promise<void> {
  const speed = opts.speed ?? null;
  if (speed === null) return;
  const modelLabel = opts.model ?? "the active model";
  let configOptions: unknown = (sessionResult as { configOptions?: unknown } | undefined)?.configOptions;
  for (const tier of ["ultrafast", "fast"] as const) {
    const wanted = speed === tier;
    const entry = parseFxSpeedOption(configOptions, tier);
    if (entry === null) {
      if (wanted) {
        emitStatus(state, fxSpeedNotOfferedLine(tier, modelLabel));
      }
      continue;
    }
    const value = wanted ? "true" : "false";
    if (entry.current === value) continue;
    try {
      const reply = await call(state, "session/set_config_option", { sessionId: state.sessionId, configId: tier, value });
      if (state.resolved) return;
      // Success is silent. Prefer fx's own refreshed view (it reflects the
      // lanes' mutual exclusion); fall back to patching the one entry we
      // just set when a reply carries no `configOptions`.
      const refreshed = (reply as { configOptions?: unknown } | undefined)?.configOptions;
      configOptions = Array.isArray(refreshed)
        ? refreshed
        : (configOptions as unknown[]).map((o) =>
            o && typeof o === "object" && (o as { id?: unknown }).id === tier
              ? { ...(o as Record<string, unknown>), currentValue: value }
              : o,
          );
    } catch (err) {
      if (state.resolved) return;
      const message = err instanceof RpcError ? (err.rawMessage ?? err.message) : String(err);
      const label = fxSpeedTierLabel(tier);
      emitStatus(
        state,
        wanted
          ? `fx: couldn't set ${label} — ${message} — running without it`
          : `fx: couldn't turn off ${label} — ${message}`,
      );
    }
  }
}

/** Reads `session/prompt`'s (fx ≥0.0.8) `usage` object and, if at least one
 *  of `FX_TURN_KEYS`' known keys is a finite number, emits it as the `turn`
 *  half of the existing `FX_USAGE_STATUS_PREFIX` sentinel (see the file
 *  header and `FxUsagePayload` in `src/shared/types.ts`) — mirroring the
 *  `usage_update` mapper branch's own malformed-tolerant handling: a
 *  non-object, `{}`, or an object with no finite-number field among those
 *  keys emits nothing rather than a chip with holes in it. Called from
 *  `runFxTurn` once `session/prompt` resolves, before the stopReason switch,
 *  so it lands on the run regardless of how the turn ended. */
function maybeEmitPromptUsage(state: FxSessionState, usage: unknown): void {
  if (!usage || typeof usage !== "object") return;
  const raw = usage as Record<string, unknown>;
  const turn: NonNullable<FxUsagePayload["turn"]> = {};
  let any = false;
  for (const key of FX_TURN_KEYS) {
    const value = raw[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      turn[key] = value;
      any = true;
    }
  }
  if (!any) return;
  const payload: FxUsagePayload = { turn };
  emitStatus(state, FX_USAGE_STATUS_PREFIX + JSON.stringify(payload));
}

/** The version of this driver's request order. Bump it when the order of the handshake's requests changes: a run
 *  frozen under an older version keeps that order (§3.1 rule 5). Version 1: `initialize`, `session/new` (or
 *  `session/resume`, then `session/load`), `session/set_config_option` for the effort, then for the speed lanes,
 *  `session/prompt`. */
export const FX_ACP_DRIVER_VERSION = 1;

/** One step of the handshake before `session/prompt`: `initialize`; the session (`session/new`, or `session/resume`
 *  falling back to `session/load`); the effort (`session/set_config_option`, when one is set); the speed lanes. */
export type FxHandshakeStep = "initialize" | "session" | "effort" | "speed";
export type FxHandshakeOrders = Readonly<Record<number, readonly FxHandshakeStep[]>>;

/** The request order of every driver version this code can still reproduce. A change of order is a new version with
 *  a new entry here; the entries of older versions stay, so a run frozen under one is replayed in its own order
 *  (the log holds those requests in that order, and the walk waits for each, F34). */
export const FX_HANDSHAKE_ORDERS: FxHandshakeOrders = {
  1: ["initialize", "session", "effort", "speed"],
};

/** The order of `version`; a version with no entry (only the current one can lack it) gets the current order. */
export function fxHandshakeOrder(version: number, orders: FxHandshakeOrders = FX_HANDSHAKE_ORDERS): readonly FxHandshakeStep[] {
  const own = orders[version];
  if (own) return own;
  const current = orders[FX_ACP_DRIVER_VERSION];
  if (!current) throw new RangeError(`no handshake order for the current fx driver version ${FX_ACP_DRIVER_VERSION}`);
  return current;
}

async function runFxTurn(
  state: FxSessionState,
  opts: {
    cwd: string;
    promptText: string;
    resumeSessionId?: string;
    continueRecovery?: boolean;
    /** Agetor's stored effort id, applied via `applyFxEffort` after
     *  `session/new`/a successful `session/resume`/`session/load` — see
     *  `FxLaunchOptions.effort`. */
    effort?: string | null;
    /** The launch model id, used only for `applyFxEffort`'s and
     *  `applyFxSpeed`'s breadcrumb text — see `FxLaunchOptions.model`. */
    model?: string;
    /** Agetor's stored speed tier, applied via `applyFxSpeed` — see
     *  `FxLaunchOptions.speed`. */
    speed?: Speed | null;
    /** See `FxLaunchOptions.profileMcpServers`. */
    profileMcpServers?: boolean;
    /** See `FxLaunchOptions.mcpServers`. */
    mcpServers?: AcpMcpServerHttp[];
  },
  order: readonly FxHandshakeStep[],
): Promise<void> {
  // A continue-recovery turn only makes sense against a prior session — fx
  // ≥0.0.8's `_meta.fx.continueRecovery` resumes a paused checkpoint by
  // session id, it does not (and cannot) start one fresh. Fail fast, before
  // spawning any RPC traffic, rather than sending a `continueRecovery`
  // prompt against a brand-new `session/new` session fx would just reject.
  if (opts.continueRecovery && !opts.resumeSessionId) {
    failTurn(state, "fx acp: continueRecovery requires a prior session id");
    return;
  }

  // fx ≥0.0.13 loads the user's profile MCP servers into an ACP session
  // only when session/new|resume|load carry this flag (see the file
  // header's 0.0.11–0.0.14 facts). On unless the harness turned it off;
  // when off the `_meta` key is omitted entirely rather than sent `false`.
  const profileMcpMeta: { _meta?: { fx: { profileMcpServers: true } } } =
    opts.profileMcpServers === false ? {} : { _meta: { fx: { profileMcpServers: true } } };

  // Emits the `FX_PROVIDER_STATUS_PREFIX` status chunk at most once per
  // turn, from whichever of session/new|resume|load's results carries a
  // `configOptions` provider entry first — see the file header's "Facts
  // verified against fx 0.0.5 through 0.0.10" section.
  let providerEmitted = false;
  function maybeEmitProvider(result: unknown): void {
    if (providerEmitted) return;
    const value = extractFxProviderValue(result);
    if (value) {
      emitStatus(state, FX_PROVIDER_STATUS_PREFIX + value);
      providerEmitted = true;
    }
  }

  let mcpServers: AcpMcpServerHttp[] = [];
  /** The result of the session request that took: what `configOptions` the effort and speed steps read. */
  let sessionResult: unknown;

  // `session/new`, used for a fresh turn and as the fallback when fx no
  // longer has the session a follow-up names. `false` once the turn settled.
  const startNewSession = async (): Promise<boolean> => {
    let result: { sessionId?: string; configOptions?: unknown } | undefined;
    try {
      result = (await call(state, "session/new", { cwd: opts.cwd, mcpServers, ...profileMcpMeta })) as typeof result;
    } catch (err) {
      failTurn(state, describeHandshakeFailure(err, "session/new", RPC_HANDSHAKE_TIMEOUT_MS));
      return false;
    }
    if (state.resolved) return false;

    const sessionId = typeof result?.sessionId === "string" ? result.sessionId : null;
    if (!sessionId) {
      failTurn(state, "fx acp: session/new response had no sessionId");
      return false;
    }
    state.sessionId = sessionId;
    state.onSessionId?.(sessionId);
    maybeEmitProvider(result);
    sessionResult = result;
    return true;
  };

  /** `session/resume`, then `session/load` when fx can't resume: true when the turn goes on to its prompt. */
  const resumeSession = async (resumeSessionId: string): Promise<boolean> => {
    state.sessionId = resumeSessionId;
    let resumed = false;
    // fx replays the session's prior `session/update` history (including a
    // still-`paused` recovery checkpoint, if there is one) onto THIS run
    // before the `session/resume` response itself arrives — see the file
    // header + `FxSessionState.replaying`. As of 0.0.9 that replay is
    // structured (`tool_call`/`tool_call_update`/`agent_message_chunk`
    // frames, not one text blob), so `state.replaying` is now also the gate
    // `handleServerNotification` uses to drop every replayed content update
    // wholesale — only `session_info_update` (the recovery + title
    // sentinels) still reaches `dispatchSessionUpdate` while this is true.
    // Flip the flag right around the call, on both the success and error
    // paths, so it's `true` for exactly the replayed updates and nothing
    // else; the `session/load` fallback below discards its replay wholesale
    // instead (`state.suppressUpdates`, which drops EVERY kind including
    // `session_info_update`) and needs no flag of its own.
    state.replaying = true;
    try {
      // The id is recorded as the request is issued, so `handleLine`'s reply branch can close the replay
      // window the instant it SEES this reply's line — see `FxSessionState.replaying` and `replayRpcId`.
      const result = await call(
        state,
        "session/resume",
        {
          sessionId: resumeSessionId,
          // Resume carries the key only when there is a server to register.
          ...(mcpServers.length ? { mcpServers } : {}),
          ...profileMcpMeta,
        },
        (id) => {
          state.replayRpcId = id;
        },
      );
      // Belt-and-braces: `handleLine`'s reply branch already cleared
      // `replaying`/`lastRecoveryJson`/`replayRpcId` the instant it observed
      // this reply's line — these are a no-op on that path. Reset the dedupe
      // key the replay window just seeded — see finding #2 ("replay-seeded
      // dedupe can swallow the first live payload of a resumed turn") in the
      // file header's recovery-channel facts. Without this, a live update
      // right after replay that happens to be byte-identical to the last
      // replayed one (e.g. a continueRecovery turn that immediately re-pauses
      // at the same attempt/message) would be silently deduped against the
      // replay and never reach the user.
      state.replaying = false;
      state.lastRecoveryJson = undefined;
      state.replayRpcId = undefined;
      maybeEmitProvider(result);
      sessionResult = result;
      resumed = true;
    } catch (err) {
      state.replaying = false;
      state.lastRecoveryJson = undefined;
      state.replayRpcId = undefined;
      if (isTimeoutError(err)) {
        failTurn(state, describeHandshakeFailure(err, "session/resume", RPC_HANDSHAKE_TIMEOUT_MS));
        return false;
      }
      // Method-not-found / invalid-params / -32600 (or any other resume
      // error) — fall back to session/load below. `-32600` is JSON-RPC's
      // generic "Invalid Request" code, not an auth-specific one — fx
      // merely reuses it for credential failures (0.0.5+, confirmed through
      // 0.0.10 — see the file header) — so it gets no special early-exit here: whether this
      // -32600 was the credential gate or fx rejecting resume as
      // unsupported, `session/load`'s own outcome (below) is what decides
      // the turn.
    }
    if (state.resolved) return false;
    if (resumed) return true;

    // fx replays the session's prior `session/update` history while
    // `session/load` is pending — 0.0.9+: structured `tool_call`/
    // `tool_call_update` frames plus assistant text, source-verified
    // `sessions.zig sendActiveHistoryUpdates`/`sendExecutionHistory` — the
    // run's own persisted events already cover that history, so it's
    // still discarded wholesale here rather than double-emitted.
    state.suppressUpdates = true;
    try {
      const loadResult = await call(
        state,
        "session/load",
        {
          sessionId: resumeSessionId,
          cwd: opts.cwd,
          mcpServers,
          ...profileMcpMeta,
        },
        (id) => {
          state.suppressRpcId = id;
        },
      );
      state.suppressUpdates = false;
      state.suppressRpcId = undefined;
      maybeEmitProvider(loadResult);
      sessionResult = loadResult;
      return !state.resolved;
    } catch (err) {
      state.suppressUpdates = false;
      state.suppressRpcId = undefined;
      if (isTimeoutError(err)) {
        failTurn(state, describeHandshakeFailure(err, "session/load", RPC_HANDSHAKE_TIMEOUT_MS));
      } else if (err instanceof RpcError && err.code === -32600) {
        // Credential re-check failed here too (0.0.5+, confirmed through
        // 0.0.10 — see the file header) — authoritative either way it reads: the same gate
        // resume just hit (load can't do better), or a non-auth "Invalid
        // Request" for which `session/load` was precisely the graceful
        // path to try. Surface fx's text verbatim, no wrapper.
        failTurn(state, err.rawMessage);
      } else if (!opts.continueRecovery && isFxSessionNotFound(err)) {
        // fx 0.0.15 saves a session only once its first turn starts, so an
        // id whose first prompt never began (an expired login, a Stop
        // during the handshake) is gone. Start over rather than fail every
        // follow-up on the same id; the new id replaces it for the next
        // turn. A continue-recovery turn has nothing to continue.
        emitStatus(state, fxSessionNotFoundStatus(resumeSessionId));
        return startNewSession();
      } else {
        failTurn(state, `fx acp: failed to resume session ${resumeSessionId}: ${errMessage(err)}`);
      }
      return false;
    }
  };

  for (const step of order) {
    if (step === "initialize") {
      let initResult: unknown;
      try {
        initResult = await call(state, "initialize", {
          // Send the NUMBER 1 — ACP's schema defines protocolVersion as a
          // number and this driver has always sent one, so nothing here
          // changes. Re-verified 2026-09-14 on both 0.0.10 and 0.0.8: a
          // *stringified* protocolVersion (`"1"`) IS rejected with
          // `-32602 "Invalid initialize params"`
          // (scratchpad/spikes/fx-0010-probe/acp-0.0.10-pv-str1-out.txt,
          // acp-0.0.8-pv-str1-out.txt). Separately, an unrecognized but
          // well-typed NUMERIC protocolVersion, e.g. 999, is accepted
          // leniently rather than rejected. Neither fact changes what this
          // driver sends.
          protocolVersion: 1,
          // `session.notices` (any non-null value — `server.zig` checks
          // `notices != .null`) opts into fx ≥0.0.14's structured `notice`
          // updates instead of `[context] …` agent text; older fx ignores the
          // unknown key.
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            session: { notices: {} },
          },
          clientInfo: { name: "agetor", version: "0" },
        });
      } catch (err) {
        failTurn(state, describeHandshakeFailure(err, "initialize", RPC_HANDSHAKE_TIMEOUT_MS));
        return;
      }
      if (state.resolved) return;
      state.steeringSupported = fxSteeringCapable(initResult);
      if (opts.mcpServers?.length) {
        if (fxHttpMcpCapable(initResult)) mcpServers = opts.mcpServers;
        else emitStatus(state, FX_MCP_UNSUPPORTED_STATUS);
      }
    } else if (step === "session") {
      const ok = opts.resumeSessionId ? await resumeSession(opts.resumeSessionId) : await startNewSession();
      if (!ok || state.resolved) return;
      state.sessionReady = true;
    } else if (step === "effort") {
      // Apply the task's stored effort — best-effort, never throw, never fail
      // the turn (see applyFxEffort). No `session/set_mode` follows: on fx
      // 0.0.14 it would write the user's own `~/.fx/settings.json` profile,
      // so `FX_PERMISSION_MODE` is the only mode channel (see the file
      // header's 0.0.11–0.0.14 facts).
      await applyFxEffort(state, sessionResult, opts);
      if (state.resolved) return;
    } else {
      await applyFxSpeed(state, sessionResult, opts);
      if (state.resolved) return;
    }
  }
  if (state.resolved) return;

  // 3. session/prompt — the ONLY turn-completion signal; no timeout. A
  // continue-recovery turn sends fx's documented `_meta.fx.continueRecovery`
  // shape instead of a normal text prompt: an EMPTY `prompt` array (fx
  // rejects a continue call that also carries new prompt content — see the
  // -32602 handling in `concludeTurn`) plus the `continueRecovery: true` flag
  // telling fx to resume the paused response it already has a checkpoint for.
  const promptParams = opts.continueRecovery
    ? { sessionId: state.sessionId, prompt: [], _meta: { fx: { continueRecovery: true } } }
    : { sessionId: state.sessionId, prompt: [{ type: "text", text: opts.promptText }] };

  // The reply is handled where it is read (`handleLine` → `onMainPromptReply`), on its own record: this only
  // sends. The steering window opens exactly when the prompt hits fx's stdin.
  state.promptRpcId = writeRequest(state, "session/prompt", promptParams);
  state.promptInFlight = true;
}

/** The reply to the main `session/prompt`, read on its own line. The turn ends here unless steers are still
 *  unanswered: fx writes each steer's deferred reply right after the main response (a cancelled turn included), so the
 *  turn waits for them (`onSteerReply`), at most `steerSettleGraceMs` once sending is on. */
function onMainPromptReply(state: FxSessionState, msg: AcpEnvelope, seq: number): void {
  if (state.promptReply || state.resolved || state.detached) return;
  state.promptInFlight = false;
  state.promptReply = promptReplyOf(msg, seq);
  state.rowSeq = seq;
  if (allSteersSettled(state)) {
    concludeTurn(state);
    return;
  }
  state.transport.onLive(() => {
    if (state.concluded || state.resolved || state.detached) return;
    state.graceTimer = setTimeout(() => {
      state.rowSeq = state.curSeq;
      concludeTurn(state);
    }, state.steerSettleGraceMs);
  });
}

/** The turn's end, worked out once from the main prompt's reply: the steers still unanswered are handed back first
 *  (before `done` resolves, so the caller has them queued), then the status lines, then the settle. */
function concludeTurn(state: FxSessionState): void {
  const reply = state.promptReply;
  if (state.concluded || state.resolved || state.detached || !reply) return;
  state.concluded = true;
  state.promptInFlight = false;
  if (state.graceTimer) clearTimeout(state.graceTimer);
  state.rowSeq = state.curSeq;
  reportSteerOutcomes(state);
  if (state.resolved) return;

  if (reply.error) {
    const err = reply.error;
    if (err.code === -32600) {
      // Credential re-check failed mid-prompt (0.0.5+, confirmed through
      // 0.0.10 — see the file header) — fx's text is user-actionable on its
      // own; surface it verbatim (via rawMessage, with no "(code -32600)"
      // suffix) instead of wrapping it in our own "session/prompt failed:"
      // prefix.
      failTurn(state, err.rawMessage);
    } else if (state.continueRecovery && err.code === -32602) {
      // fx's own validation errors for a continue-recovery call are
      // user-actionable on their own — "No paused model response to
      // continue", "This session does not support durable recovery",
      // "Recovery continuation cannot include a new prompt" — surface
      // verbatim exactly like the -32600 credential case above, rather than
      // the generic wrapper below (which a plain "-32602 (code -32602)"
      // wrapped string would read as an internal error, not guidance).
      failTurn(state, err.rawMessage);
    } else {
      failTurn(state, `fx acp: session/prompt failed: ${errMessage(err)}`);
    }
    return;
  }

  // A NORMAL (non-continue) prompt just RAN on a session whose replay
  // carried a `paused` recovery checkpoint — fx consumes that checkpoint the
  // moment an ordinary prompt runs (see the file header), so by now it's
  // genuinely gone regardless of this turn's own outcome. Emit the
  // `{state:"cleared"}` sentinel here, only once `session/prompt` has
  // actually RESOLVED with a result (any stopReason) — not before sending it
  // (see finding #4 in the file header: emitting it pre-send made the
  // transcript's last sentinel read "cleared" even when the RPC itself then
  // failed at the transport/credential level, e.g. `-32600`/timeout/process
  // death, which leaves the checkpoint intact in fx while every Resume
  // affordance had already vanished from agetor) — and before the
  // stopReason switch below, so it lands regardless of how the turn ended.
  // The error and death paths above all return before reaching here, so they
  // correctly emit nothing and leave `replayedPaused` as-is. Reset the two
  // fields that fed it so a later replay in the SAME process can't re-trigger
  // this branch a second time.
  if (!state.continueRecovery && state.replayedPaused) {
    const cleared: FxRecoveryPayload = { state: "cleared" };
    const clearedJson = JSON.stringify(cleared);
    emitStatus(state, FX_RECOVERY_STATUS_PREFIX + clearedJson);
    state.lastRecoveryJson = clearedJson;
    state.lastRecovery = undefined;
    state.replayedPaused = false;
  }

  // fx ≥0.0.8's `usage` object on the prompt result — the `turn` half of
  // the shared `FX_USAGE_STATUS_PREFIX` sentinel (see the file header).
  // Read BEFORE the stopReason switch so it lands on the run regardless of
  // how the turn ended (including a `refused` turn, whose `usage` is
  // typically `{}` and so emits nothing).
  maybeEmitPromptUsage(state, reply.result?.usage);

  const stopReason = reply.result?.stopReason ?? "unknown";
  switch (stopReason) {
    case "end_turn":
      settleFx(state, 0);
      return;
    case "cancelled":
      // See the comment in cancelFxTurn: the orchestrator's own
      // `handle.cancelled` flag is authoritative for cancelled-vs-failed.
      settleFx(state, 1);
      return;
    // fx's actual wire strings (`types.zig StopReason`, byte-identical
    // 0.0.7→0.0.10): `max_output_tokens`, `max_model_turns`, `refused`. The
    // ACP-canonical names (`max_tokens`, `max_turn_requests`, `refusal`)
    // this switch used to check ALONE never matched anything fx actually
    // sends — every real non-end_turn/non-cancelled stop fell through to
    // the "unexpected stopReason" default below instead (still correctly
    // `settleFx(state, 1)`, so no run was ever mis-recorded — only this
    // status line's reason text was wrong). Both vocabularies are accepted
    // here now; the ACP-canonical names are kept for forward compatibility.
    // On a `refused` turn specifically, the reason has already arrived as
    // ordinary `agent_message_chunk` assistant prose (e.g.
    // "AI_GATEWAY_API_KEY authentication failed · HTTP 401" for an
    // *invalid* key — a *missing* key instead fails `initialize` with
    // -32600 and never reaches this switch at all) — this status line is
    // supplementary, not the sole place the reason is surfaced.
    case "max_tokens":
    case "max_output_tokens":
    case "max_turn_requests":
    case "max_model_turns":
      emitStatus(state, `fx turn ended: ${stopReason}`);
      settleFx(state, 1);
      return;
    case "refusal":
    case "refused": {
      // A `refused` stop is exactly what fx reports when it exhausted its
      // Gateway retry budget and gave up (see the file header's recovery
      // -channel facts) — `state.lastRecovery` is only set from a LIVE
      // (non-replayed) recovery update this turn (see the
      // `session_info_update` case in `mapFxUpdate`), so this only enriches
      // when THIS run is the one that actually paused, never a resumed
      // follow-up merely replaying an old checkpoint. See
      // `fxRefusedStatusLine` for the resumability check itself.
      emitStatus(state, fxRefusedStatusLine(stopReason, state.lastRecovery));
      settleFx(state, 1);
      return;
    }
    default:
      // Includes fx 0.0.14's `yielded`, which fx sends only when the host
      // gave the turn a deadline — agetor never sets one, so it can't occur
      // here and needs no case of its own.
      emitStatus(state, `fx turn ended with unexpected stopReason: ${stopReason}`);
      settleFx(state, 1);
  }
}

/**
 * The plain "fx turn ended: `<stopReason>`" status line emitted for a
 * `refused`/`refusal` stop, enriched with the attempt count and a
 * "resumable" note exactly when `recovery` is a paused checkpoint the
 * Resume affordance can actually act on — i.e. {@link isFxRecoveryResumable}
 * (`state === "paused"` AND `requiredAction` absent or `continue_later`),
 * the SAME predicate every Resume affordance (RunPanel's paused notice, the
 * CLI, the TUI) already gates on. Finding #3 in the file header: this used
 * to check `recovery?.state === "paused"` alone, which could enrich a
 * status line with "— resumable" for a pause Resume can't actually act on
 * (e.g. `requiredAction: "inspect_uncertain_tool"`, which needs a human
 * decision). Exported and pure so it's unit-testable without spawning a
 * fake ACP server; the only caller is the stopReason switch in `runFxTurn`.
 * The attempt fraction is omitted entirely when either number is unknown,
 * rather than printing a partial "N/undefined".
 */
export function fxRefusedStatusLine(stopReason: string, recovery: FxRecoveryPayload | undefined): string {
  if (!isFxRecoveryResumable(recovery)) return `fx turn ended: ${stopReason}`;
  const fraction =
    typeof recovery!.attempt === "number" && typeof recovery!.attemptLimit === "number"
      ? ` after ${recovery!.attempt}/${recovery!.attemptLimit} attempts`
      : "";
  return `fx turn ended: ${stopReason} (response paused${fraction} — resumable)`;
}

function isTimeoutError(err: unknown): boolean {
  return err instanceof RpcTimeoutError;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function describeHandshakeFailure(err: unknown, step: string, timeoutMs: number): string {
  if (isTimeoutError(err)) {
    return `${SESSION_DIED_STATUS_PREFIX}fx did not respond to ${step} within ${timeoutMs}ms`;
  }
  // A real ACP error response (e.g. the unauthenticated-binary case) is
  // user-actionable on its own — surface its message verbatim rather than
  // wrapping it, so e.g. "fx needs access to Vercel AI Gateway…" reads
  // cleanly in the run panel.
  return errMessage(err);
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Public surface — mirrors the export shape of the other drivers so
 * the orchestrator/agents.ts wiring is mechanical.
 * ────────────────────────────────────────────────────────────────────────── */

export interface FxLaunchOptions {
  taskId: string;
  runId: string;
  /** fx argv from `buildCommand` — `[fxBin, "acp", "--model", id,
   *  "--log-file", <dataDir>/fx-logs/<runId>.log]`. This driver does not
   *  append anything to it; the prompt rides over the ACP `session/prompt`
   *  call, not argv. Used by the default (direct) transport; a host launch
   *  has them already. */
  argv?: string[];
  /** Env to forward into the fx process (`FX_PERMISSION_MODE` + any harness
   *  env, e.g. a HOME override). Merged on top of `process.env` so PATH and
   *  friends still resolve. Used by the default (direct) transport. */
  env?: Record<string, string>;
  cwd: string;
  /** The prompt text, delivered via `session/prompt`'s `prompt` array. */
  promptText: string;
  /** Agetor's permission mode — drives this driver's
   *  `session/request_permission` auto-answer policy. fx itself learns the
   *  mode only from `FX_PERMISSION_MODE` in `env`: this driver never sends
   *  `session/set_mode`, which on fx 0.0.14 saves the mode into the user's
   *  own `~/.fx/settings.json` profile (see the file header). */
  mode: FxMode;
  /** Set on a follow-up turn to resume (or, on failure, load) a prior ACP
   *  session instead of opening a new one via `session/new`. */
  resumeSessionId?: string;
  /** fx ≥0.0.8's `_meta.fx.continueRecovery` turn shape — continues a model
   *  response fx paused after exhausting its Gateway retry budget, instead
   *  of sending a new prompt. Requires `resumeSessionId` (fx resumes a
   *  specific session's checkpoint, it can't start one fresh); `promptText`
   *  is ignored on this kind of turn — fx rejects a continue call that also
   *  carries new prompt content (see `runFxTurn`'s `session/prompt` params
   *  and its `-32602` handling). */
  continueRecovery?: boolean;
  /** Agetor's stored effort id for this task (`low|medium|high|xhigh|max|
   *  none|auto`), sent verbatim as fx's `session/set_config_option` `value`
   *  — see `applyFxEffort`. `null`/`undefined` means the task has no effort
   *  set, in which case this driver sends nothing and leaves the session's
   *  effort exactly as fx's own default. Wired end-to-end from `agents.ts`
   *  as of wave 2 (see `docs/plans/fx-0.0.10-compat.md` T4) — optional here
   *  so this file typechecks standalone during wave 1. */
  effort?: string | null;
  /** The launch model id (fx's Gateway model id, e.g. `zai/glm-5.3-flash`)
   *  — used only for `applyFxEffort`'s breadcrumb text, never sent as its
   *  own RPC field (the model itself is already pinned by `argv`'s
   *  `--model` flag at spawn time). Optional and falls back to the element
   *  following `--model` in `argv` when omitted, so a wave-1 caller that
   *  doesn't pass it explicitly still gets a real model name in any
   *  breadcrumb rather than the generic "the active model" fallback. */
  model?: string;
  /** Agetor's stored speed tier, reconciled against the session's fx
   *  ≥0.0.13 `fast`/`ultrafast` configOptions — see `applyFxSpeed`.
   *  `null`/`undefined` skips speed reconciliation entirely. */
  speed?: Speed | null;
  /** Whether to ask fx (≥0.0.13) to load the user's profile MCP servers
   *  into the session via `_meta.fx.profileMcpServers: true` on
   *  `session/new`/`resume`/`load`. `undefined` means on (agents.ts passes
   *  the harness toggle, `harness.profileMcpServers !== false`); `false`
   *  omits the `_meta` key entirely. */
  profileMcpServers?: boolean;
  /** HTTP MCP servers to register on this launch's session (a pipeline step's
   *  `pipeline` server). Their header values are secrets: they go to fx on
   *  stdin only, and are redacted from everything the driver emits. */
  mcpServers?: AcpMcpServerHttp[];
  onChunk: ChunkHandler;
  /** Fires once with fx's `sessionId`, immediately after `session/new`
   *  resolves on the first turn (persisted as `runs.fx_session_id`). Not
   *  called again on a resumed turn — the session id is already known. */
  onSessionId?: (id: string) => void;
  /** Called once per steer (`SpawnedAgent.steer`) fx did not deliver to the
   *  model before the turn ended — dropped, refused, or unanswered — with
   *  its text, always BEFORE `done` resolves, so the caller can queue it as
   *  the next turn. Returns whether it did: `FX_STEER_DROPPED_STATUS` is
   *  written only on `true`. Never called for an absorbed steer. */
  onSteerDropped?: (text: string, info?: { msg?: string; replayed: boolean }) => boolean;
  /** Test-only override of `STEER_SETTLE_GRACE_MS`. */
  steerSettleGraceMs?: number;
  /** How the child is reached. Default: today's direct `coreSpawn` child that dies with the core. */
  transport?: AcpTransport;
  /** Default: `registerFxPermission` (the card id is chosen there; T60 gives it the stable one). */
  registerPermission?: FxRegisterPermission;
  /** The driver version the run was frozen with: it picks the request order (`FX_HANDSHAKE_ORDERS`), so a run
   *  started under an older order is replayed in that order (§3.1 rule 5). Default: this code's own version. */
  driverVersion?: number;
  /** The request order of each driver version. Tests give another table; production uses `FX_HANDSHAKE_ORDERS`. */
  handshakeOrders?: FxHandshakeOrders;
  /** Which launch of the run's message this host is (1 for the first; a restart is 2): in every row id of a host above the first, so its
   *  records, which number from 1 again, do not collide with the first host's rows. Default 1 (an earlier build's ids). */
  hostOrdinal?: number;
}

/** The bearer tokens of the MCP servers: what fx's errors and stderr may echo (it echoes the params it was sent). */
export function fxMcpSecrets(servers: AcpMcpServerHttp[] | undefined): string[] {
  return (servers ?? []).flatMap((s) => s.headers.map((h) => h.value.replace(/^Bearer /, ""))).filter(Boolean);
}

/** Strip the MCP servers' bearer tokens from emitted text: fx's errors and
 *  stderr may echo the params it was sent, and chunks are persisted. */
function redactMcpSecrets(onChunk: ChunkHandler, servers: AcpMcpServerHttp[] | undefined): ChunkHandler {
  const secrets = fxMcpSecrets(servers);
  if (secrets.length === 0) return onChunk;
  return (stream, data, lineUuid) =>
    onChunk(stream, secrets.reduce((text, secret) => text.replaceAll(secret, "[redacted]"), data), lineUuid);
}

/** What `spawnFxViaAcp` returns: the plain handle, `steer` taking the message id a host records, and whether the end
 *  of the turn was read from a log being replayed. */
export interface FxAgent extends SpawnedAgent {
  /** Fold a follow-up into the running turn. Over a host `msg` (the `queued_inputs` id) is required: without it the
   *  steer is declined and the caller queues it. */
  steer: (line: string, msg?: string) => boolean;
  /** `done` settled while the log was still being replayed: the turn ended before this core read it, so the effects
   *  of its end (a paused run's auto-resume, `noteFxRunSettled`) are not this core's to run a second time. */
  settledInReplay: () => boolean;
}

/**
 * Drive one fx `acp` turn over a transport (see the file header for
 * why): by default a direct child with piped stdio that dies with the core, or
 * an agent host that keeps it running while the core is away (`spawnFxOnHost`,
 * `reattachFxOnHost`). Returns a `SpawnedAgent` whose `done` resolves when
 * the turn ends: 0 on `stopReason: "end_turn"`, 1 on every other outcome —
 * `cancelled`; fx's real wire stop reasons (`max_output_tokens`,
 * `max_model_turns`, `refused`); the ACP-canonical names kept for forward
 * compatibility (`max_tokens`, `max_turn_requests`, `refusal`); a protocol
 * error; or process death (see `concludeTurn` and the file header).
 */
export function spawnFxViaAcp(opts: FxLaunchOptions): FxAgent {
  let transport: AcpTransport;
  if (opts.transport) {
    transport = opts.transport;
  } else if (opts.argv && opts.env) {
    const [bin] = opts.argv;
    if (!bin) {
      opts.onChunk("stderr", "fx acp: empty argv — nothing to spawn", undefined);
      return { kill: () => { /* nothing to kill */ }, steer: () => false, settledInReplay: () => false, done: Promise.resolve(1) };
    }
    ensureLogDirForArgv(opts.argv);
    // The child goes through `coreSpawn` (the one place that disclaims and scrubs the master API token from `env`).
    transport = createDirectAcpTransport({ argv: opts.argv, cwd: opts.cwd, env: opts.env, label: "fx" });
    liveDirectTransports.add(transport);
  } else {
    throw new TypeError("spawnFxViaAcp: pass a transport, or the argv and env of the direct child");
  }

  // `opts.model` isn't threaded through from `agents.ts` until wave 2 (see
  // `FxLaunchOptions.model`'s doc) — fall back to the argv's own `--model`
  // value so `applyFxEffort`'s breadcrumb names a real model.
  const model = opts.model ?? (opts.argv ? argvValueAfter(opts.argv, "--model") : undefined);

  let resolveDone: (code: number) => void = () => { /* replaced synchronously below */ };
  const done = new Promise<number>((resolve) => { resolveDone = resolve; });

  const state: FxSessionState = {
    taskId: opts.taskId,
    runId: opts.runId,
    transport,
    mode: opts.mode,
    onChunk: redactMcpSecrets(opts.onChunk, opts.mcpServers),
    onSessionId: opts.onSessionId,
    registerPermission: opts.registerPermission ?? defaultRegisterPermission,
    ids: new FxRowIds(opts.runId, opts.hostOrdinal),
    curSeq: 0,
    rowSeq: 0,
    nextRpcId: 1,
    pending: new Map(),
    stderrRing: [],
    stepTimers: new Set(),
    sessionId: opts.resumeSessionId ?? null,
    sessionReady: false,
    logOnlyGate: false,
    suppressUpdates: false,
    cardIdByRequestId: new Map(),
    seenLineUuids: new Set(),
    coalescer: new FxTextCoalescer(),
    internalToolIds: new Set(),
    steeringSupported: false,
    promptInFlight: false,
    concluded: false,
    continueRecovery: opts.continueRecovery === true,
    model,
    pendingSteers: new Map(),
    onSteerDropped: opts.onSteerDropped,
    steerSettleGraceMs: opts.steerSettleGraceMs ?? STEER_SETTLE_GRACE_MS,
    resolved: false,
    detached: false,
    logOnly: false,
    ended: false,
    killRequested: false,
    cancelRequested: false,
    settledInReplay: false,
    lastReplaySeq: -1,
    resolveDone,
    done,
  };
  fxSessions.set(opts.taskId, state);

  transport.onStdout((line, meta) => handleLine(state, line, meta));
  transport.onStderr((line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    state.stderrRing.push(trimmed);
    if (state.stderrRing.length > STDERR_RING_SIZE) state.stderrRing.shift();
  });
  transport.onFatal((message) => {
    state.rowSeq = state.curSeq;
    failTurn(state, `${SESSION_DIED_STATUS_PREFIX}${message}`);
  });

  // Death watch: an unexpected process exit before we've settled the turn
  // (initialize/session/new/prompt never got their response) is a genuine
  // death, not an orderly finish — surface the shared sentinel + last stderr
  // for context. The verdict waits until the output has ended AND the exit
  // code is known, then one macrotask more: the exit can be known before the
  // last lines were dispatched (the terminal `session/prompt` response, or a
  // protocol-error reply), and racing ahead of them would clobber an
  // actionable result/error with a generic "session died" status.
  let exitCode: number | null | undefined;
  const judgeDeath = (): void => {
    if (!state.ended || exitCode === undefined) return;
    setTimeout(() => {
      if (state.resolved || state.detached) return;
      state.rowSeq = state.curSeq;
      const tail = state.stderrRing.length > 0 ? `\n${state.stderrRing.join("\n")}` : "";
      failTurn(state, `${SESSION_DIED_STATUS_PREFIX}fx process exited unexpectedly (code ${exitCode})${tail}`);
    }, 0);
  };
  transport.onStdoutEnd(() => {
    onStdoutEnd(state);
    judgeDeath();
  });
  void transport.exited.then((code) => {
    exitCode = code;
    judgeDeath();
  }).catch(() => { /* `exited` doesn't reject in practice, but stay defensive */ });

  const order = fxHandshakeOrder(opts.driverVersion ?? FX_ACP_DRIVER_VERSION, opts.handshakeOrders);
  void runFxTurn(
    state,
    {
      cwd: opts.cwd,
      promptText: opts.promptText,
      resumeSessionId: opts.resumeSessionId,
      continueRecovery: opts.continueRecovery,
      effort: opts.effort,
      model,
      speed: opts.speed,
      profileMcpServers: opts.profileMcpServers,
      mcpServers: opts.mcpServers,
    },
    order,
  ).catch((err) => {
    failTurn(state, `fx acp: unexpected driver error: ${errMessage(err)}`);
  });

  transport.start({
    // A recorded Stop is the user's Stop again.
    cancel: () => {
      void cancelFxTurn(state);
    },
    // A recorded steer is the steer again, with the text of its queued message.
    steer: (msg, text) => {
      steerFx(state, text, msg, true);
    },
    logOnly: () => {
      // The session gate stays as it is: a handshake cut off before the session reply must not let the history of
      // `session/load` in as this run's rows. The reply, when the log holds it, opens it.
      state.logOnly = true;
      state.logOnlyGate = !state.sessionReady;
      abandonHandshake(state);
    },
    detached: () => {
      // The core lets go; the host keeps the agent. A message still half received is dropped, not flushed under its
      // final id: INSERT OR IGNORE would keep the cut-off row (F37). Nothing settles.
      state.detached = true;
      state.coalescer.drop();
      if (state.graceTimer) clearTimeout(state.graceTimer);
      abandonHandshake(state);
      if (fxSessions.get(state.taskId) === state) fxSessions.delete(state.taskId);
      liveDirectTransports.delete(state.transport);
      for (const cardId of state.cardIdByRequestId.values()) answerFxPermission(cardId, { cancelled: true });
      state.cardIdByRequestId.clear();
    },
  });

  return {
    kill: () => { void cancelFxTurn(state); },
    // fx's ACP session has no mid-turn keystroke channel — a follow-up sent
    // while a turn is in flight is offered to `steer` first (fx ≥0.0.13);
    // when that declines it folds into the orchestrator's queue and is
    // delivered as a fresh turn (new process, `--resume`-equivalent via
    // `session/resume`/`session/load`), same as cursor/gemini.
    steer: (line: string, msg?: string) => steerFx(state, line, msg),
    settledInReplay: () => state.settledInReplay,
    done,
  };
}

// -- over an agent host -----------------------------------------------------------------------------------------

/** What an fx host stores as its frozen driver options (`HostLaunch.driver`): no secrets, no environment. The step
 *  token is not here: it is recomputed from `pipelineStepTaskId` when a core attaches again. */
export interface FxFrozenDriver extends AcpFrozenDriver {
  taskId: string;
  runId: string;
  cwd: string;
  mode: string;
  model: string | null;
  resumeSessionId: string | null;
  continueRecovery: boolean;
  effort: string | null;
  speed: Speed | null;
  profileMcpServers: boolean | null;
  /** The pipeline step whose MCP server the session registers, when it does. */
  pipelineStepTaskId: string | null;
  /** The host's launch ordinal (see `FxLaunchOptions.hostOrdinal`); absent in options an earlier build froze, which read as 1. */
  hostOrdinal?: number;
}

/**
 * P7, F35: the host answers `session/request_permission` by this policy, so a turn goes on with no core
 * connected. It is today's decision of `respondPermissionRequest`: `yolo` (Full access) takes `allow_once`, then
 * `allow_always`, then whatever is offered; a mode this code doesn't know takes `reject_once`, then
 * `reject_always`, and is cancelled when neither is offered; `auto` and `ask` leave the request to the core, which
 * makes a card of it (fx's `auto` does not auto-allow).
 */
export function fxHostAutoReply(mode: string): AcpAutoReply {
  if (mode === "yolo") return { kind: "by-kind", prefer: ["allow_once", "allow_always"], fallbackToFirst: true, cancelWhenStopped: true };
  if (mode === "auto" || mode === "ask") return { kind: "none" };
  return { kind: "by-kind", prefer: ["reject_once", "reject_always"], fallbackToFirst: false };
}

export function freezeFxDriver(
  o: Pick<FxLaunchOptions, "taskId" | "runId" | "cwd" | "mode" | "resumeSessionId" | "continueRecovery" | "effort" | "speed" | "profileMcpServers" | "hostOrdinal"> & {
    model?: string;
    pipelineStepTaskId?: string;
  },
): FxFrozenDriver {
  return {
    version: FX_ACP_DRIVER_VERSION,
    taskId: o.taskId,
    runId: o.runId,
    cwd: o.cwd,
    mode: o.mode,
    model: o.model ?? null,
    resumeSessionId: o.resumeSessionId ?? null,
    continueRecovery: o.continueRecovery === true,
    effort: o.effort ?? null,
    speed: o.speed ?? null,
    profileMcpServers: o.profileMcpServers ?? null,
    pipelineStepTaskId: o.pipelineStepTaskId ?? null,
    ...(o.hostOrdinal !== undefined && o.hostOrdinal > 1 ? { hostOrdinal: o.hostOrdinal } : {}),
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** The frozen options a host holds, or null when they are not ours. */
export function parseFrozenFxDriver(v: unknown): FxFrozenDriver | null {
  if (!isRecord(v)) return null;
  const { version, taskId, runId, cwd, mode, model, resumeSessionId, continueRecovery, effort, speed, profileMcpServers, pipelineStepTaskId, hostOrdinal } = v;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return null;
  if (typeof taskId !== "string" || typeof runId !== "string" || typeof cwd !== "string" || typeof mode !== "string") return null;
  if (model !== null && typeof model !== "string") return null;
  if (resumeSessionId !== null && typeof resumeSessionId !== "string") return null;
  if (typeof continueRecovery !== "boolean") return null;
  if (effort !== null && typeof effort !== "string") return null;
  if (speed !== null && speed !== "fast" && speed !== "ultrafast") return null;
  if (profileMcpServers !== null && typeof profileMcpServers !== "boolean") return null;
  if (pipelineStepTaskId !== null && typeof pipelineStepTaskId !== "string") return null;
  return {
    version, taskId, runId, cwd, mode, model, resumeSessionId, continueRecovery, effort, speed, profileMcpServers, pipelineStepTaskId,
    ...(typeof hostOrdinal === "number" && Number.isInteger(hostOrdinal) && hostOrdinal > 1 ? { hostOrdinal } : {}),
  };
}

/** What a driver on a host adds to the plain handle. */
export interface FxHostAgent extends FxAgent {
  /** Let go of the host without ending it: the driver drops what is half done and settles nothing (P3). */
  dispose(): void;
}

export interface FxHostSeams {
  /** The text of a queued message (a first prompt that must be sent again, or a recorded steer). Default: `queued_inputs`. */
  steerText?: (msg: string) => Promise<string | null>;
  registerPermission?: FxRegisterPermission;
  /** Replay stall limit (§3.1 rule 5); tests lower it. */
  stallMs?: number;
  /** The size of one page of the replayed history (`REPLAY_PAGE_RECORDS`, `REPLAY_PAGE_BYTES`). */
  pageRecords?: number;
  pageBytes?: number;
  handshakeOrders?: FxHandshakeOrders;
  steerSettleGraceMs?: number;
}

export interface FxHostLaunch extends Omit<FxLaunchOptions, "transport" | "driverVersion" | "handshakeOrders" | "registerPermission"> {
  dataDir: string;
  /** The first prompt's `queued_inputs` id; `promptText` is its text. */
  firstMsg: string;
  /** The pipeline step whose server `mcpServers` registers: frozen, so a later core can mint the token again. */
  pipelineStepTaskId?: string;
  hostOptions?: AcpHostLaunchOptions["hostOptions"];
}

export type FxHostResult =
  | {
      outcome: "ready";
      agent: FxHostAgent;
      transport: AcpHostTransport;
      hostId: string;
      /** The host may still be starting (§3.2 "unknown"): keep the run. */
      launchPending: boolean;
    }
  /** The agent never started. */
  | { outcome: "failed"; hostId: string; message: string };

function hostAgent(agent: FxAgent, transport: AcpHostTransport): FxHostAgent {
  return Object.assign(agent, { dispose: () => transport.dispose() });
}

async function defaultSteerText(msg: string): Promise<string | null> {
  // Loaded here, not at the top: the data directory is opened by this import, which the pure parts of this file avoid.
  const { queuedInputs } = await import("./db-async.ts");
  return (await queuedInputs.get(msg))?.expanded ?? null;
}

/** How many times the message was launched (`queued_inputs.attempts`), or null when the row cannot be read. */
async function storedLaunchCount(msg: string): Promise<number | null> {
  const { queuedInputs } = await import("./db-async.ts");
  return (await queuedInputs.get(msg).catch(() => null))?.attempts ?? null;
}

/**
 * Start an fx turn on a new host and drive it. T60 calls this from `spawnAgent`: the host starts fx (`acp` mode,
 * `fxHostAutoReply(mode)`, the pipeline step token in `acp.redact` so it never reaches the log), and this process
 * holds the driver. Over a host nothing is lost when the core goes: `reattachFxOnHost` builds the same driver again
 * and replays the log.
 */
export async function spawnFxOnHost(opts: FxHostLaunch & FxHostSeams): Promise<FxHostResult> {
  if (!opts.argv || !opts.env) throw new TypeError("spawnFxOnHost: the agent's argv and env are required");
  ensureLogDirForArgv(opts.argv);
  const model = opts.model ?? argvValueAfter(opts.argv, "--model");
  // The message's stored launch count: 2 for the host a restart (§3.3 row 6) starts after a first one that never read the prompt.
  const hostOrdinal = opts.hostOrdinal ?? Math.max(1, (await storedLaunchCount(opts.firstMsg)) ?? 1);
  const made = await createAcpHostTransport({
    dataDir: opts.dataDir,
    taskId: opts.taskId,
    runId: opts.runId,
    currentDriverVersion: FX_ACP_DRIVER_VERSION,
    driver: freezeFxDriver({ ...opts, hostOrdinal, ...(model !== undefined ? { model } : {}) }),
    how: {
      launch: {
        argv: opts.argv,
        cwd: opts.cwd,
        env: opts.env,
        first: { msg: opts.firstMsg, text: opts.promptText },
        acp: { autoReply: fxHostAutoReply(opts.mode), redact: fxMcpSecrets(opts.mcpServers) },
        ...(opts.hostOptions ? { hostOptions: opts.hostOptions } : {}),
      },
    },
    steerText: opts.steerText ?? defaultSteerText,
    ...(opts.stallMs !== undefined ? { stallMs: opts.stallMs } : {}),
    ...(opts.pageRecords !== undefined ? { pageRecords: opts.pageRecords } : {}),
    ...(opts.pageBytes !== undefined ? { pageBytes: opts.pageBytes } : {}),
  });
  if (made.outcome === "failed") return made;
  const { dataDir: _dataDir, firstMsg: _firstMsg, pipelineStepTaskId: _step, hostOptions: _hostOptions, ...launch } = opts;
  void _dataDir; void _firstMsg; void _step; void _hostOptions;
  const agent = spawnFxViaAcp({
    ...launch,
    hostOrdinal,
    ...(model !== undefined ? { model } : {}),
    transport: made.transport,
    ...(opts.registerPermission ? { registerPermission: opts.registerPermission } : {}),
    ...(opts.handshakeOrders ? { handshakeOrders: opts.handshakeOrders } : {}),
  });
  return { outcome: "ready", agent: hostAgent(agent, made.transport), transport: made.transport, hostId: made.hostId, launchPending: made.launchPending };
}

export interface FxReattach extends FxHostSeams {
  dataDir: string;
  hostId: string;
  onChunk: ChunkHandler;
  onSessionId?: (id: string) => void;
  onSteerDropped?: FxLaunchOptions["onSteerDropped"];
  /** The MCP servers of the frozen pipeline step, with a token minted again. Default: the step's `pipeline` server
   *  on this core's loopback port with `stepTokenFor(step)`. */
  mcpServers?: (pipelineStepTaskId: string) => Promise<AcpMcpServerHttp[]>;
  /** What a log-only follow builds its driver from when the host's frozen options cannot be read (or the first prompt's
   *  text is gone from `queued_inputs`): the run's own facts (§3.1 rule 5). Absent, those cases are `bad-driver` /
   *  `no-first-prompt` and the caller waits. */
  logOnlyFallback?: AcpLogOnlyFallback<FxFrozenDriver>;
}

export type FxReattachResult =
  | { outcome: "ready"; agent: FxHostAgent; transport: AcpHostTransport; frozen: FxFrozenDriver }
  /** No usable `<id>.json`, so no frozen options: §3.3 row 10 (orphan). */
  | { outcome: "no-state"; reason: string }
  | { outcome: "bad-driver" }
  /** The first prompt's text is not in `queued_inputs`, and the log may not hold the prompt yet. */
  | { outcome: "no-first-prompt" };

async function defaultMcpServers(stepTaskId: string): Promise<AcpMcpServerHttp[]> {
  // Loaded here: both modules reach the data directory and the API port.
  const { stepTokenFor } = await import("./pipeline-mcp.ts");
  const { acpMcpServer, pipelineMcpUrl } = await import("./pipeline-mcp-registration.ts");
  return [acpMcpServer(pipelineMcpUrl(stepTaskId), stepTokenFor(stepTaskId))];
}

/**
 * Join a running or dead fx host after a core restart (§3.3 rows 4 to 8): build the driver from the frozen options
 * the host holds and the first prompt, and replay the log from record 1 through it (§3.1). The result reports
 * through `agent.done` (the run's real end, from the log; `agent.settledInReplay()` says it was read from the log),
 * `transport.restartNeeded` (§3.3 row 6: nothing was sent, start the run again) and `transport.onGone` (the host
 * died; `done` has settled only if the log held an `exit`: otherwise §3.3 row 8 is T60's). The step token is
 * minted again here: the driver never reads it from the log (the host redacted it before it wrote a line).
 */
export async function reattachFxOnHost(opts: FxReattach): Promise<FxReattachResult> {
  let st: ReturnType<typeof readHostState>;
  try {
    st = readHostState(opts.dataDir, opts.hostId);
  } catch (e) {
    return { outcome: "no-state", reason: e instanceof Error ? e.message : String(e) }; // not a host id
  }
  if (st.kind !== "ok") return { outcome: "no-state", reason: st.kind === "missing" ? "missing" : st.reason };
  let frozen = parseFrozenFxDriver(st.state.driver);
  if (!frozen) {
    if (!opts.logOnlyFallback) return { outcome: "bad-driver" };
    frozen = { ...opts.logOnlyFallback, version: FX_ACP_DRIVER_VERSION + 1 }; // a driver this code cannot reproduce: log-only
  }
  const firstMsg = await readFirstPromptMsg(opts.dataDir, opts.hostId);
  const steerText = opts.steerText ?? defaultSteerText;
  // A continueRecovery turn sends no prompt text, so the text of its first message is not needed (only that it was sent).
  let promptText: string | null;
  if (frozen.continueRecovery) promptText = firstMsg === null ? null : "";
  else promptText = firstMsg === null ? null : await steerText(firstMsg);
  if (promptText === null) {
    // No prompt in the log yet (the host is still starting): the caller asks again. A prompt whose text is gone from
    // `queued_inputs` can never be sent again: the run is followed from its log only.
    if (firstMsg === null || !opts.logOnlyFallback) return { outcome: "no-first-prompt" };
    promptText = "";
    if (frozen.version <= FX_ACP_DRIVER_VERSION) frozen = { ...frozen, version: FX_ACP_DRIVER_VERSION + 1 };
  }
  const mcpServers = frozen.pipelineStepTaskId !== null ? await (opts.mcpServers ?? defaultMcpServers)(frozen.pipelineStepTaskId) : undefined;
  const made = await createAcpHostTransport({
    dataDir: opts.dataDir,
    taskId: frozen.taskId,
    runId: frozen.runId,
    currentDriverVersion: FX_ACP_DRIVER_VERSION,
    driver: frozen,
    how: { attach: { hostId: opts.hostId, acp: { autoReply: fxHostAutoReply(frozen.mode) } } },
    steerText,
    ...(opts.stallMs !== undefined ? { stallMs: opts.stallMs } : {}),
    ...(opts.pageRecords !== undefined ? { pageRecords: opts.pageRecords } : {}),
    ...(opts.pageBytes !== undefined ? { pageBytes: opts.pageBytes } : {}),
  });
  if (made.outcome === "failed") return { outcome: "no-state", reason: made.message };
  const agent = spawnFxViaAcp({
    taskId: frozen.taskId,
    runId: frozen.runId,
    cwd: frozen.cwd,
    promptText,
    mode: frozen.mode as FxMode,
    ...(frozen.resumeSessionId !== null ? { resumeSessionId: frozen.resumeSessionId } : {}),
    continueRecovery: frozen.continueRecovery,
    effort: frozen.effort,
    ...(frozen.model !== null ? { model: frozen.model } : {}),
    speed: frozen.speed,
    ...(frozen.profileMcpServers !== null ? { profileMcpServers: frozen.profileMcpServers } : {}),
    ...(frozen.hostOrdinal !== undefined ? { hostOrdinal: frozen.hostOrdinal } : {}),
    ...(mcpServers ? { mcpServers } : {}),
    onChunk: opts.onChunk,
    ...(opts.onSessionId ? { onSessionId: opts.onSessionId } : {}),
    ...(opts.onSteerDropped ? { onSteerDropped: opts.onSteerDropped } : {}),
    ...(opts.steerSettleGraceMs !== undefined ? { steerSettleGraceMs: opts.steerSettleGraceMs } : {}),
    transport: made.transport,
    driverVersion: frozen.version,
    ...(opts.registerPermission ? { registerPermission: opts.registerPermission } : {}),
    ...(opts.handshakeOrders ? { handshakeOrders: opts.handshakeOrders } : {}),
  });
  return { outcome: "ready", agent: hostAgent(agent, made.transport), transport: made.transport, frozen };
}

/** True when a live fx turn is registered for this task. */
export function fxSessionActive(taskId: string): boolean {
  return fxSessions.has(taskId);
}

/**
 * Tear down a task's fx session: kill the child process (if any) and dispose
 * in-memory state. Best-effort and non-throwing — called from deleteTask /
 * archiveTask and on a cross-kind agent switch. Safe to call when no fx
 * session exists for this task. Over a host the kill is the host's `stop`.
 */
export function dropFxSession(taskId: string): void {
  const state = fxSessions.get(taskId);
  if (!state) return;
  killProc(state);
  if (!state.resolved) settleFx(state, 1);
}
