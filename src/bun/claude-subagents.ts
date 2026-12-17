/* ────────────────────────────────────────────────────────────────────────── *
 * Background / sub-agent tracking.
 *
 * When a claude task spawns a sub-agent (the Agent/Task tool — Explore,
 * general-purpose, …, whether synchronous or run-in-background), claude writes
 * that agent's FULL transcript to its own sidechain file, a sibling of the main
 * session JSONL we already tail:
 *
 *   ~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl            ← main stream
 *   ~/.claude/projects/<encoded-cwd>/<sessionId>/subagents/
 *         agent-<agentId>.jsonl      ← per-subagent transcript (isSidechain:true)
 *         agent-<agentId>.meta.json  ← { agentType, description, toolUseId, spawnDepth }
 *
 * The `<sessionId>/subagents/` dir is created lazily — it only exists once a
 * sub-agent has run. We watch it, tail each `agent-*.jsonl` with the SAME
 * mapper the main stream uses (`mapJsonlEventToChunks`), and persist/emit each
 * event tagged with the subagent's id so the run panel can render a read-only
 * per-subagent tab. The main session JSONL still shows the launching `Agent`
 * tool-use card; the tab is the drill-in.
 *
 * A `running` row settles via one of FOUR signals, in rough order of how
 * often each fires: (1) the subagent's own file reaching an assistant
 * `stop_reason:"end_turn"` line and then going idle for `DONE_IDLE_MS`
 * (`checkDone` below); (2) a `<task-notification>` for it landing in the MAIN
 * session JSONL — this covers BOTH workflow containers AND ordinary
 * async/background subagent rows (`scanLineForTaskNotification` below; live
 * dispatch of the same notification via the session tailer's `fireBackgroundTaskSettled`
 * is one-shot and never re-dispatched on reattach, so once the session tailer is
 * gone this scan is the only restart-safe path left for an async agent); (3)
 * this module's own scan of the MAIN session JSONL for a `tool_result` block
 * whose `tool_use_id` matches a tracked subagent's `toolUseId`
 * (`scanLineForToolResult` below) — the fallback for a *synchronous*
 * top-level subagent whose own file never gets a terminal end_turn line (a
 * flush loss under concurrent subagents) and which gets no task-notification
 * either; (4) a terminal staleness backstop (`checkStale` below) that settles
 * a `running` row with no `sawEndOfTurn` and no newly-appended bytes for
 * `STALE_SUBAGENT_SETTLE_MS` — the last resort for a row whose transcript
 * lost its end_turn AND whose one-shot receipt (2)/(3) is gone or was never
 * written. All four funnel through `settleSubagentById` so the DB write /
 * lifecycle emit / hold-release bookkeeping only lives in one place.
 *
 * Signal (3) has a stub guard in front of it: an ASYNC agent's `tool_result`
 * is an *immediate* launch acknowledgement (`toolUseResult.status ===
 * "async_launched"`), not a real completion. `scanLineForToolResult` detects
 * that shape and, instead of settling, marks the row `isAsync` and retires
 * its `toolUseId` — a real `tool_result` never arrives for an async agent, so
 * leaving the id live would only risk a future mis-settle. From then on,
 * signals (2) and (4) are the only ones that can close the row.
 *
 * A settled row can never be resurrected by REPLAYED history. Every row
 * records a `replayFloor` — the source file's size at the moment its
 * `FileState` was created: for a rehydrated row (reattach/boot) that's the
 * file's size as of THAT attach; for a row that is BORN settled (a workflow
 * agent discovered under an already-settled container — see W7 below) it's
 * the file's size at the moment of discovery, not 0, precisely because such a
 * row already has "history" (its own never-before-tailed content) that must
 * not be mistaken for a live resume; a genuinely freshly-discovered RUNNING
 * file gets floor 0, since nothing about it has been read yet, let alone
 * settled. `tailFile`'s resume-detection (the "flip back to running" block)
 * only fires for a batch whose *starting* offset is at or beyond that floor;
 * bytes below the floor are replayed history — read again on every
 * attach/reattach from offset 0 — and must never flip a settled row back to
 * running, retire its `toolUseId`, or re-emit a `started` lifecycle, even
 * though those same bytes still flow through the mapper (persist/emit) and
 * still latch `sawEndOfTurn` like any other unseen line. A workflow agent row
 * additionally can never flip back while its CONTAINER is settled, regardless
 * of the floor — the cascade invariant ("nothing under a settled container
 * runs") holds at every tick, not just at discovery.
 *
 * A row settled via an AUTHORITATIVE receipt (a `<task-notification>` or a
 * journal `result` line — `receiptSettled` on the `FileState`) is even harder
 * to resurrect than an ordinary (`inferred`, e.g. `checkDone`/`checkStale`/a
 * real `tool_result`) settle: once receipt-settled, only a genuinely new `user`
 * line (a fresh prompt to a resumed agent) can flip it back to running —
 * trailing `assistant`/`attachment` lines flushed after the receipt cannot,
 * since the harness receipt is authoritative and claude never continues a
 * finished agent without a new user turn. An inferred settle of a fresh
 * in-session row stays flippable by ANY unseen line beyond the floor, by
 * design — `checkStale`'s self-correction (a falsely-stale row resuming)
 * depends on that looseness.
 *
 * (`parentKind: "opencode_subagent"` rows belong to OpenCode tasks, not this
 * watcher: their `sourcePath` is a pseudo `opencode-session:<child>` id that
 * `opencode-subagents.ts` fills from `session export` — never tailed here.)
 *
 * ── Workflows (`/workflow`) ────────────────────────────────────────────────
 *
 * A Workflow is claude's multi-agent orchestration tool. It is ALWAYS launched
 * in the background (its tool_result is an immediate `async_launched` stub), so
 * without tracking it the parent turn ends and the card jumps to `review` while
 * the workflow is still churning. Its on-disk layout is a subdirectory of the
 * same `subagents/` dir above:
 *
 *   <sessionId>/subagents/workflows/<wf_runId>/
 *         agent-<agentId>.jsonl      ← per workflow-agent transcript (sidechain)
 *         agent-<agentId>.meta.json  ← { agentType: "workflow-subagent", spawnDepth, model }
 *         journal.jsonl              ← harness-written per-agent receipts
 *
 * We model a workflow as TWO kinds of `subagents` row:
 *   • one CONTAINER row (`parentKind: "workflow"`, id = the workflow's harness
 *     taskId, sourcePath = the transcript dir). It is `running` for the
 *     workflow's WHOLE lifetime — launch line → completion notification — which
 *     is what keeps the card held in `running` across the idle gaps *between*
 *     agent waves. Nothing tails it (a directory is not a transcript); it is
 *     deliberately never entered into the `files` map.
 *   • one AGENT row per `agent-*.jsonl` (`parentKind: "workflow_agent"`), tailed
 *     by the exact same machinery regular subagents use, so each renders as a
 *     read-only tab.
 *
 * Container settle signals: (1) the completion `<task-notification>` reaching
 * the session tailer live (→ `settleSubagentById` via the orchestrator — that path
 * needs no code here, the row PK *is* the notification's `<task-id>`);
 * (2) this module's own main-JSONL scan matching that same notification — the
 * restart-safe backstop, since boot reconciliation arms only the watcher and no
 * session tailer; (3) the generic orphan paths. Agent rows settle on their own
 * end_turn idle, on a `journal.jsonl` `result` receipt (the harness receipt is
 * immune to the terminal-line flush loss that concurrent agents can hit — a
 * workflow runs up to ~10 at once), or by CASCADE when their container settles.
 *
 * ── Background shells (`Bash(run_in_background:true)`) ────────────────────
 *
 * A `Bash` tool call with `run_in_background: true` is claude's own shell-
 * backgrounding primitive — structurally unrelated to the Agent/Task/Workflow
 * tools above. The model fires off a long-running command (a build, an e2e
 * suite) and keeps working while it runs. There is no sidecar transcript file
 * and no `subagents/` dir entry at all — just an immediate stub `tool_result`
 * in the MAIN session JSONL naming a `backgroundTaskId`, and a raw
 * stdout+stderr redirect file at a path claude reports in that stub's
 * human-readable text. Without tracking it, `discover()`'s glob never sees
 * it, `subagents.hasRunning` never counts it, and the task releases to
 * `review` while the shell is still running.
 *
 * We model it as one `subagents` row (`parentKind: "bg_session"`,
 * `agentType: "shell"`, id = `backgroundTaskId`), built from a two-line
 * correlation over the MAIN session JSONL — an assistant `tool_use` line
 * remembered in a small pending map (`scanLineForBgShellLaunch`), then
 * matched against the immediate stub `tool_result` that names the
 * `backgroundTaskId` (`scanLineForBgShellStub`), both called from
 * `scanMainSignals` — rather than from any sidecar file, since there isn't
 * one. The row's `sourcePath` is the shell's output file, best-effort
 * regex-parsed from the stub's text (explicitly NOT a stable contract — a
 * parse miss still creates the row, just with no tab content; see
 * `scanLineForBgShellStub`). Live output tailing (`tailBgShells`) reads that
 * file raw and persists/emits it as a `stdout` stream tagged with the row's
 * id — there is no JSONL mapper involved, unlike every other stream in this
 * file.
 *
 * Settle signals, all funnelling through `settleSubagentById` like every
 * other row kind: (1) the completion `<task-notification>` — its `<task-id>`
 * IS the `backgroundTaskId`, so the existing LIVE orchestrator dispatch
 * (`setBackgroundTaskSettledHandler`) and the restart-safe
 * `scanLineForTaskNotification` scan both settle this row with ZERO changes
 * to their own id-matching logic, only a new lookup against `bgShells`
 * (review fix R2: that lookup also unconditionally latches `receiptSettled`,
 * even when the row was already ceiling-settled to `completed`, so a
 * trailing buffered flush after the harness's own authoritative receipt can
 * never resurrect it — see `scanLineForTaskNotification`'s bg-shell branch);
 * (2) a bounded ceiling (`checkBgShellCeiling`) — `(Bash timeout ?? a
 * default) + a margin` since the shell's LAST SIGN OF LIFE (review fix R1:
 * anchored on `lastAppendAt`, not the immutable `startedAt` — an anchor that
 * never moves would settle an actively-writing shell and then immediately
 * flip it back on the very next output batch, oscillating forever), settling
 * `completed` (inferred) if the notification never arrives, so a lost
 * receipt can never wedge the row `running` forever; a ceiling-settled
 * (never receipt-settled) row flips back to `running` if its output file
 * keeps growing afterwards, for at most one more margin window past the
 * settle (review fix R3 — see `checkBgShellCeiling`) — the same
 * bounce-rather-than-strand trade-off `checkStale` (W4) makes for file-backed
 * rows, applied here because the ceiling is itself only a guess. There is no
 * end-of-turn/staleness idle-detection for a bg shell (no transcript to go
 * idle by construction, so it is never entered into `files` and `checkStale`
 * never sees it) — the ceiling is its only backstop besides the notification
 * and the generic orphan paths, which cover it automatically (kind-agnostic).
 *
 * Gated behind `AGETOR_TRACK_BG_SHELLS`, nested under `ENABLED` exactly like
 * `WORKFLOWS_ENABLED` — see `BG_SHELLS_ENABLED`.
 *
 * ── Monitors (the `Monitor` tool) ──────────────────────────────────────────
 *
 * A `Monitor` tool call is claude's own long-running-watch primitive — what
 * `/loop` and "watch this log" workflows use. The model arms a shell command
 * (`tail -f a build log`, `poll a CI run`) and gets notified on every event
 * the command produces, without polling or sleeping itself. Structurally it
 * is the closest existing kind to a background shell: no sidecar transcript
 * file, no `subagents/` dir entry — just two lines in the MAIN session
 * JSONL to correlate a launch, and a `<task-notification>` for every event
 * afterwards. Unlike a bg shell, though, a monitor's own notifications are
 * NOT a stub-then-done story: a monitor typically fires MANY notifications
 * over its life (one per event it observes) and only the LAST one is a
 * completion — every prior one is pure activity the card must stay `running`
 * through, not a receipt to settle on.
 *
 * Verified live shapes (claude-code 2.1.241):
 *   - Launch, half 1 — assistant `tool_use`:
 *       {"type":"assistant","message":{"content":[{"type":"tool_use",
 *        "id":"toolu_01…","name":"Monitor","input":{"command":"tail -f …",
 *        "description":"serial re-run of 3 specs","timeout_ms":1500000,
 *        "persistent":false}}]}}
 *     `persistent:true` means no timeout — the monitor ends only via
 *     TaskStop.
 *   - Launch, half 2 — the immediate stub `tool_result`:
 *       {"type":"user","message":{"content":[{"tool_use_id":"toolu_01…",
 *        "type":"tool_result","content":"Monitor started (task bvkdtb50u,
 *        timeout 1500000ms). You will be notified on each event. Keep
 *        working — do not poll or sleep. …"}]},
 *        "toolUseResult":{"taskId":"bvkdtb50u","timeoutMs":1500000,
 *        "persistent":false},"timestamp":"2026-08-24T17:29:33.236Z"}
 *     The correlation key is `taskId` — NOT `backgroundTaskId` (bg shells)
 *     — and it is also the row PK / the `<task-id>` every later
 *     notification for this monitor carries.
 *   - Event — a `queue-operation`/`enqueue` line AND a synthetic `user` line
 *     tagged `origin.kind:"task-notification"` (the SAME dual-shape ordinary
 *     background-task notifications use), both carrying:
 *       <task-notification>
 *         <task-id>bvkdtb50u</task-id>
 *         <summary>Monitor event: "serial re-run of 3 specs"</summary>
 *         <event>Error: expect(locator).toBeVisible() failed …</event>
 *       </task-notification>
 *     Critically, an ordinary event carries NO `<status>` tag — the presence
 *     of a `<status>` (or its absence) can't distinguish an event from a
 *     completion the way it does for every other notified kind.
 *   - Terminal (timeout) — the identical envelope with
 *     `<event>[Monitor timed out — re-arm if needed.]</event>`. A TaskStop'd
 *     monitor's exact shape is unverified — inferred to carry either a
 *     terminal `<status>` (the CLI's generic "was stopped" template) or
 *     another bracketed `[Monitor …]` event, hence `MONITOR_TERMINAL_EVENT_RE`
 *     recognising several verbs defensively, not just "timed out".
 *   - There is NO heartbeat line at all while a monitor is alive between
 *     events — a quiet monitor produces zero bytes anywhere this module can
 *     see, which is exactly why it needs its own ceiling (below) rather than
 *     the file-backed staleness backstop (`checkStale`) that assumes a
 *     transcript to go quiet.
 *
 * We model a monitor as one `subagents` row (`parentKind: "monitor"`,
 * `agentType: "monitor"`, id = the launch stub's `taskId`), tracked in its
 * OWN map (`monitors`, a `MonitorState` — deliberately NOT a `FileState`,
 * mirroring `WorkflowState`/`BgShellState`'s "own map, never `files`"
 * posture: there is no transcript file to tail, so none of `FileState`'s
 * uuid-dedup/end_turn-detection/mapper machinery applies). Row creation is
 * the same two-line launch correlation the bg-shell half uses —
 * `scanLineForMonitorLaunch` (prefilters on `"name":"Monitor"`, remembers
 * `{description, timeoutMs, persistent}` under the tool_use id in a capped
 * pending map) then `scanLineForMonitorStub` (prefilters on `"taskId"` +
 * `Monitor started`, correlates via the enclosing `tool_use_id`, inserts the
 * row) — both called from `scanMainSignals` alongside the bg-shell scans.
 *
 * The ONE monitor-specific piece of logic is the receipt rule
 * (`applyMonitorNotification`, plus its DB-only twin
 * `applyMonitorNotificationForRow` for a watcher-less task): a notification
 * naming a tracked monitor is TERMINAL iff its `<status>` is one of
 * `TERMINAL_NOTIFICATION_STATUSES` OR its `<event>` text (trimmed) matches
 * `MONITOR_TERMINAL_EVENT_RE` — a both-ends-anchored match against the
 * verified live shape (`[Monitor timed out — re-arm if needed.]`), not a
 * prefix match, so an ordinary event that merely STARTS with bracketed
 * status-looking text can't be misread as terminal (code review finding #2).
 * Anything else is ACTIVITY, not completion. Terminal settles the row
 * exactly like every other kind (`settleSubagentById(id, "completed",
 * "receipt")`, latching `receiptSettled` first — same unconditional-latch
 * posture bg shells use, see review fix R2 in
 * `scanLineForTaskNotification`'s doc — so a ceiling-settled row can never be
 * resurrected by a stray trailing receipt). Activity bumps `lastActivityAt`,
 * persists+emits the `<event>` text as a `stdout` line on the monitor's own
 * tab (dedup key `monitor:<id>:<fnv1aHex(block)>[:<bucket>]` for an ordinary
 * event, `monitor:<id>:terminal:<fnv1aHex(block)>` for a terminal one — see
 * `persistMonitorEvent`'s doc for the `terminal:` marker's purpose (finding
 * #3) and the timestamp-bucket's (finding #5); a content hash, not an
 * offset, because the SAME event legitimately arrives via two adjacent
 * lines — the `queue-operation` enqueue and the `user`/origin line — in one
 * scan pass, not just across a restart replay), and flips a ceiling-settled
 * (never receipt-settled) row back to `running`, mirroring
 * `checkBgShellCeiling`'s flip-back for the same "the ceiling was only a
 * guess" reason — ALSO discarding the row's own `timeoutMs`/`persistent`
 * (code review finding #1(b)) so it falls to the activity-anchored ceiling
 * rule from here on, exactly like a rehydrated row; see `checkMonitorCeiling`
 * below for why that matters.
 *
 * `checkMonitorCeiling` is the bounded-hold half: a monitor has no file to
 * grow, so its ceiling has no growth-watch counterpart to
 * `checkBgShellCeiling`'s — flip-back happens ONLY through
 * `applyMonitorNotification` reacting to a later event, never a per-tick
 * `statSync`. A timed monitor (`persistent === false`, `timeoutMs` known)
 * settles once its deadline has passed AND it has additionally gone quiet
 * for a margin (`now > startedAt + timeoutMs + MONITOR_TIMEOUT_MARGIN_MS &&
 * now - lastActivityAt > MONITOR_TIMEOUT_MARGIN_MS`) — claude itself kills
 * the monitor at its own deadline, so this only fires when that
 * termination's notification is lost. The silence requirement (code review
 * finding #1(a)) exists alongside the flip-back's `timeoutMs` reset above
 * for a reason: the deadline half of the check is otherwise IMMUTABLE, so
 * without BOTH fixes together, the very next tick after a flip-back would
 * immediately re-settle the row right back (the deadline is still in the
 * past) — an oscillation, not a one-time false settle. A persistent
 * monitor, or one rehydrated after a restart or flipped back from a ceiling
 * settle (`timeoutMs`/`persistent` are in-memory only, never persisted — a
 * reattached OR flipped-back row always falls into this branch), settles
 * once `now - lastActivityAt > MONITOR_DEFAULT_STALE_MS` — the same
 * activity-anchored staleness posture `checkStale`/`checkBgShellCeiling`
 * both use, since a persistent monitor's lifetime legitimately spans long
 * idle gaps between events with no other terminal signal besides TaskStop.
 *
 * Live dispatch (`handleBackgroundTaskNotification`, the module export the
 * orchestrator's `setBackgroundTaskSettledHandler` wiring calls in place of
 * `settleSubagentById` directly) routes a notification to the task's
 * attached watcher's own `applyMonitorNotification` when it already tracks
 * the id as a monitor — the cheapest, most in-sync path — and only falls
 * back to the DB-only `applyMonitorNotificationForRow` when no watcher
 * knows the id yet (a spawn/first-notification race, or a genuine gap in
 * coverage). A watcher that's attached but tracks NO monitors at all skips
 * even the DB lookup (`hasAnyMonitor()`, code review finding #8) — cheaper
 * than probing for an id that structurally cannot be a monitor row for this
 * task. Every OTHER id — the overwhelming majority, since only monitors get
 * this treatment — keeps today's exact behavior: `settleSubagentById(id,
 * "completed", "receipt")` unconditionally, since a notification for a
 * subagent/workflow/bg-shell row IS always terminal.
 *
 * Rehydration routes a `parentKind === "monitor"` DB row into `monitors`
 * (never `files`), seeding `lastActivityAt` to the rehydration timestamp. Its
 * flip-back gate (`ceilingSettled`/`receiptSettled`) is derived from what's
 * actually on record in `run_events`, not just the DB `status` column (code
 * review finding #3(b)): a `monitor:<id>:terminal:*` line_uuid on record
 * means an AUTHORITATIVE receipt closed this row (`receiptSettled: true`,
 * never flips back); its absence on an otherwise-`completed` row means only
 * `checkMonitorCeiling`'s GUESS closed it (`ceilingSettled: true`, flip-back
 * gate stays open) — see `attachSubagentWatcher`'s `parentKind === "monitor"`
 * branch. This is what makes flip-back survive a restart: the guarantee is
 * precisely "a REPLAYED line (already in `run_events`, by its dedup key)
 * never flips a row back, on ANY path; a genuinely NEW non-terminal event
 * DOES flip it back — whether or not a watcher is attached, and whether or
 * not agetor has restarted since the row was settled" (code review finding
 * #3, all three sub-parts together: the `terminal:` line_uuid marker, this
 * rehydration derivation, and `applyMonitorNotificationForRow`'s own
 * watcher-less flip-back for the no-watcher-attached case).
 *
 * Gated behind `AGETOR_TRACK_MONITORS`, nested under `ENABLED` exactly like
 * `BG_SHELLS_ENABLED`/`WORKFLOWS_ENABLED` — see `MONITORS_ENABLED`.
 *
 * This module is READ-ONLY w.r.t. the agent: it watches files and tails them.
 * It never spawns, signals, or tears down an agent session — `detach()` only
 * closes fs watchers + the poll timer.
 *
 * The format is internal to claude and the docs warn it can change between
 * versions, so everything here is defensive (missing dir / meta / fields all
 * degrade gracefully) and gated behind AGETOR_TRACK_SUBAGENTS (default on),
 * with the workflow half additionally gated behind AGETOR_TRACK_WORKFLOWS,
 * the bg-shell half behind AGETOR_TRACK_BG_SHELLS, and the monitor half
 * behind AGETOR_TRACK_MONITORS (all default on, nested under the former —
 * see `WORKFLOWS_ENABLED` / `BG_SHELLS_ENABLED` / `MONITORS_ENABLED`).
 * A parse error on one subagent file can never affect the main stream — it is
 * isolated to that file's tail.
 * ────────────────────────────────────────────────────────────────────────── */

import { lstat } from "node:fs/promises";
import {
  statSync,
  lstatSync,
  readSync,
  closeSync,
  readdirSync,
  type Stats,
} from "node:fs";
import path from "node:path";
import { runs, subagents as subagentsDb, tasks, type AppendedEvent } from "./db-async.ts";
import { isDbWorkerError } from "./db-core/errors.ts";
import { appendAndEmit } from "./run-emit-queue.ts";
import { formatApiErrorDetail, mapParsedEventToChunks } from "./claude-transcript.ts";
import {
  createTranscriptClient,
  TranscriptClientError,
  type ParsedLine,
  type TranscriptClient,
} from "./transcript-client.ts";
import { TOO_LARGE_ERROR } from "./transcript-parse.ts";
import { transcriptWorkerFactory } from "./worker-entry.ts";
import { beginLagLabel } from "./event-loop-lag.ts";
import type { RunEvent, Subagent, SubagentEvent, SubagentStatus } from "../shared/types.ts";
import { isPlainDirBelow, openReadNoFollow } from "./no-follow.ts";

/** Off only when explicitly disabled. The watcher is cheap when idle, but the
 *  flag lets us kill it entirely if a future claude layout change breaks the
 *  on-disk assumptions, without shipping a new build. */
const ENABLED = process.env.AGETOR_TRACK_SUBAGENTS !== "0";

/** Workflow tracking (container row + per-agent rows + journal receipts), off
 *  only when explicitly disabled — and implicitly off whenever subagent
 *  tracking as a whole is. Nested deliberately: a workflow is a *kind* of
 *  background agent, so disabling the outer switch must disable this too.
 *  Setting `AGETOR_TRACK_WORKFLOWS=0` restores the pre-feature behavior exactly
 *  (no rows → no hold → no tabs), which is the rollback lever if a future
 *  claude layout change breaks the on-disk assumptions above.
 *
 *  Read once at module load, mirroring `ENABLED`. A test that needs the flag
 *  off must set the env var and then re-import this module under a
 *  cache-busting specifier (`./claude-subagents.ts?gate=<uuid>`), the same
 *  idiom the AGETOR_TRACK_SUBAGENTS test already uses. */
const WORKFLOWS_ENABLED = ENABLED && process.env.AGETOR_TRACK_WORKFLOWS !== "0";

/** Background-shell tracking (`Bash(run_in_background:true)` rows), off only
 *  when explicitly disabled — and implicitly off whenever subagent tracking as
 *  a whole is. Nested exactly like `WORKFLOWS_ENABLED`: a bg shell is a *kind*
 *  of background agent, so disabling the outer switch must disable this too.
 *  A bg shell writes no sidecar file `discover()`'s glob could ever find (it's
 *  a raw stdout/stderr redirect, not a JSONL transcript under `subagents/`),
 *  so `AGETOR_TRACK_BG_SHELLS=0` restores the pre-feature behavior exactly (no
 *  rows → no hold → no tab) — the rollback lever if a future claude CLI change
 *  breaks the on-disk assumptions in the module header's "Background shells"
 *  section. Read once at module load, mirroring `WORKFLOWS_ENABLED` (see that
 *  constant's doc for the cache-busting re-import idiom a test needs to flip
 *  this after the module has already loaded). */
const BG_SHELLS_ENABLED = ENABLED && process.env.AGETOR_TRACK_BG_SHELLS !== "0";

/** Monitor tracking (the `Monitor` tool — what `/loop` and "watch this log"
 *  workflows use), off only when explicitly disabled — and implicitly off
 *  whenever subagent tracking as a whole is. Nested exactly like
 *  `BG_SHELLS_ENABLED`/`WORKFLOWS_ENABLED`: a Monitor is a *kind* of
 *  background agent, so disabling the outer switch must disable this too. A
 *  Monitor writes no sidecar file `discover()`'s glob could ever find (its
 *  whole lifecycle lives in lines of the MAIN session JSONL, exactly like a
 *  bg shell — see the module header's "Monitors" section), so
 *  `AGETOR_TRACK_MONITORS=0` restores the pre-feature behavior exactly (no
 *  rows → no hold → no tab) — the rollback lever if a future claude CLI
 *  change breaks the on-disk assumptions documented there. Read once at
 *  module load, mirroring `BG_SHELLS_ENABLED` (see that constant's doc for
 *  the cache-busting re-import idiom a test needs to flip this after the
 *  module has already loaded). */
const MONITORS_ENABLED = ENABLED && process.env.AGETOR_TRACK_MONITORS !== "0";

/** Directory (under `<sessionId>/subagents/`) claude writes workflow transcript
 *  dirs into — one `<wf_runId>/` subdir per launched workflow. Created lazily,
 *  so every read of it tolerates ENOENT. */
const WORKFLOWS_SUBDIR = "workflows";

/** Per-agent completion receipts the workflow harness writes, one NDJSON line
 *  per lifecycle transition, inside each workflow transcript dir. */
const JOURNAL_FILE = "journal.jsonl";

/** Fix 9 — `<status>` values `scanLineForTaskNotification` recognises as
 *  terminal ("this agent/workflow is over, settle it"). Any OTHER non-empty
 *  status is treated conservatively as unrecognised (skip the settle, log
 *  once) rather than assumed terminal — see that function's doc. */
const TERMINAL_NOTIFICATION_STATUSES = new Set(["completed", "failed", "killed", "stopped"]);

/** How far back from the end of the MAIN session JSONL a freshly-attached
 *  watcher starts scanning for workflow signals (see the clamp in
 *  `attachSubagentWatcher`). Sized to comfortably span the last few turns of a
 *  session — a workflow launch line is a few hundred bytes and what matters is
 *  catching one issued shortly before agetor stopped — while keeping the
 *  synchronous read at attach bounded no matter how long the session has run
 *  (real transcripts reach tens of MB, and boot reconciliation attaches
 *  several watchers in one window). */
const REPLAY_WINDOW_BYTES = 4 * 1024 * 1024;

/** Poll cadence while at least one subagent is still running — fast enough to
 *  feel live in the panel, cheap enough (a stat per file) to run per task. */
const FAST_POLL_MS = 600;
/** Cadence when nothing is running (or the dir doesn't exist yet). A board of
 *  completed-but-undeleted tasks shouldn't burn CPU; mirrors the main scraper's
 *  idle-throttle lesson. */
const SLOW_POLL_MS = 4000;
/** Deeper idle tier: once this watcher has discovered zero subagents for the
 *  task AND seen no discovery and no change on disk (`IDLE_PROBE_MS`) for
 *  `DEEP_IDLE_AFTER_MS`, back off further to this cadence. Covers the common
 *  case of a task whose agent never spawns a sub-agent at all — most tasks —
 *  which otherwise pays `SLOW_POLL_MS` (a `readdirSync`) forever. */
const DEEP_IDLE_POLL_MS = 10_000;
/** How long with nothing running and nothing changed before backing off to
 *  `DEEP_IDLE_POLL_MS`. */
const DEEP_IDLE_AFTER_MS = 60_000;
/** While the next pass is further away than this, two `lstat`s this often: a
 *  moved mtime of the subagents folder (a subagent file appeared) brings the
 *  pass forward, and a grown main transcript keeps the deep-idle tier away.
 *
 *  This is the whole of it on purpose: NEVER `fs.watch` a folder in the core.
 *  On macOS Bun serves that through FSEvents and waits for the system's
 *  `fseventsd` on the calling thread, both to open and to close it. With that
 *  service busy, a bare script measured 23.5 s for one open and 26 s for one
 *  close: a frozen core, at every attach and detach. (`fs.watch` on a FILE
 *  uses kqueue and stayed under 4 ms beside it.) */
const IDLE_PROBE_MS = 1000;
/** After a subagent's transcript shows an end_turn and then goes quiet for this
 *  long, treat it as finished. A later append (a resumed background agent)
 *  flips it back to running. */
const DONE_IDLE_MS = 1500;
/** W4 — terminal staleness backstop. A `running` file-backed row that has
 *  produced NO new bytes for this long, and never latched `sawEndOfTurn`, is
 *  settled `completed` by `checkStale` regardless of whether any of the other
 *  three settle signals ever fires — the last resort for a transcript that
 *  lost its terminal end_turn line (a known claude flush-loss class) AND
 *  whose one-shot notification/tool_result receipt is gone or was never
 *  written (root-caused as D3 in the plan doc — see the module header).
 *  Deliberately long: this is a backstop for a truly wedged row, not a
 *  substitute for `DONE_IDLE_MS`, so it must comfortably outlast any
 *  legitimate long-running tool call. Overridable via `AGETOR_SUBAGENT_STALE_MS`
 *  for tests and for an operator who hits a false-positive with an unusually
 *  slow agent — `Number(...)` on an unset/invalid value yields `NaN`, and
 *  `NaN || default` falls through to the default exactly like the falsy-string
 *  case, so any non-numeric override is silently ignored rather than crashing
 *  the watcher. Note `0` also cannot disable this backstop — `0 || default`
 *  falls through to the default exactly like `NaN`/unset, so there is no
 *  env-var kill switch for this specific check (use `AGETOR_TRACK_SUBAGENTS=0`
 *  to disable the whole module instead). Read once at module load, mirroring
 *  `WORKFLOWS_ENABLED` above — a test that needs a different threshold must
 *  set the env var and re-import this module under a cache-busting specifier
 *  (`./claude-subagents.ts?stale=<uuid>`), the same idiom `WORKFLOWS_ENABLED`'s
 *  own doc describes; setting `AGETOR_SUBAGENT_STALE_MS` after this module has
 *  already loaded has no effect on the constant below. */
const STALE_SUBAGENT_SETTLE_MS = Number(process.env.AGETOR_SUBAGENT_STALE_MS) || 10 * 60_000;

/** Ceiling default for a tracked background shell (see the module header's
 *  "Background shells" section) whose Bash `input.timeout` was absent (the
 *  model didn't set one) OR whose row was rehydrated — a restart loses the
 *  in-memory-only `BgShellState.timeoutMs` (not persisted; no column for it),
 *  so a reattached row always falls back to this default regardless of what
 *  the original launch specified. Same NaN/0-falls-through posture as
 *  `STALE_SUBAGENT_SETTLE_MS` above: `Number(...)` on an unset/invalid
 *  `AGETOR_BG_SHELL_STALE_MS` yields `NaN`, and `NaN || default` (like
 *  `0 || default`) falls through silently rather than crashing the watcher or
 *  disabling the ceiling — there is no env-var kill switch for the ceiling
 *  itself, only for the whole feature (`AGETOR_TRACK_BG_SHELLS=0`). Read once
 *  at module load, mirroring `STALE_SUBAGENT_SETTLE_MS`. */
const BG_SHELL_DEFAULT_TIMEOUT_MS = Number(process.env.AGETOR_BG_SHELL_STALE_MS) || 30 * 60_000;

/** Grace margin added on top of a bg shell's own ceiling (explicit Bash
 *  `timeout` or `BG_SHELL_DEFAULT_TIMEOUT_MS`) before `checkBgShellCeiling`
 *  infers completion. Gives the CLI's own timeout enforcement — and the
 *  completion notification it triggers — a head start to arrive first, so the
 *  common case never touches the ceiling at all; only a genuinely lost
 *  notification falls through to it. */
const BG_SHELL_TIMEOUT_MARGIN_MS = 2 * 60_000;

/** Cap on `bgShellPending` (the toolUseId -> {description,timeoutMs} map
 *  bridging a bg-shell launch line to its immediate stub, see
 *  `scanLineForBgShellLaunch`). Entries are pruned on consumption by the stub
 *  half, so this only matters if a stub is ever lost (a malformed line, a
 *  future claude CLI shape change) — without a cap, a long-lived session that
 *  keeps launching bg shells whose stubs never arrive would grow this map
 *  unboundedly. The oldest entry is evicted to make room, on the assumption
 *  that a launch still pending behind this many newer ones is never coming. */
const BG_SHELL_PENDING_MAX = 50;

/** Review fix R4 — per-batch cap on `tailBgShells`'s read of a bg shell's raw
 *  output file (see `readAppendedSync`'s `maxBytes`). Unlike a JSONL
 *  transcript (bounded by line-at-a-time parsing), a bg shell's stdout+stderr
 *  redirect has no inherent batch size: a chatty command (a verbose build, a
 *  noisy test run) can append hundreds of MB between polls, and reading it
 *  all in one shot would balloon a single `Buffer.alloc`, a single SQLite
 *  `run_events` row, and a single SSE frame all at once. Clamping means the
 *  worst case is `BG_SHELL_BATCH_MAX_BYTES` per shell per tick — the
 *  remainder simply drains over however many subsequent ticks it takes,
 *  which the offset-derived `bgshell:<id>:<offset>` line_uuid scheme already
 *  tolerates without any change (each partial batch is still keyed by its
 *  own starting offset). No env override — this is an internal safety valve,
 *  not a tunable, mirroring `BG_SHELL_TIMEOUT_MARGIN_MS`'s posture. */
const BG_SHELL_BATCH_MAX_BYTES = 256 * 1024;

/** Grace margin added on top of a TIMED monitor's own `timeout_ms` (from its
 *  launch line) before `checkMonitorCeiling` infers completion — mirrors
 *  `BG_SHELL_TIMEOUT_MARGIN_MS` exactly, for the identical reason: gives
 *  claude's own timeout enforcement (and the `[Monitor timed out…]`
 *  notification it triggers) a head start to arrive first, so the common
 *  case never touches the ceiling at all. */
const MONITOR_TIMEOUT_MARGIN_MS = 2 * 60_000;

/** Ceiling for a PERSISTENT monitor (`persistent: true`, no `timeout_ms` to
 *  key off) or a REHYDRATED one (a restart loses the in-memory-only
 *  `MonitorState.timeoutMs`/`persistent` — no columns for either, mirroring
 *  `BgShellState.timeoutMs`'s posture): `checkMonitorCeiling` settles such a
 *  row once it has produced no activity (a notification event, not just a
 *  heartbeat — monitors have none) for this long. Same NaN/0-falls-through
 *  posture as `STALE_SUBAGENT_SETTLE_MS`/`BG_SHELL_DEFAULT_TIMEOUT_MS`:
 *  `Number(...)` on an unset/invalid `AGETOR_MONITOR_STALE_MS` yields `NaN`,
 *  and `NaN || default` falls through silently rather than crashing the
 *  watcher or disabling the ceiling — there is no env-var kill switch for
 *  the ceiling itself, only for the whole feature (`AGETOR_TRACK_MONITORS=0`).
 *  Read once at module load, mirroring `STALE_SUBAGENT_SETTLE_MS`. */
const MONITOR_DEFAULT_STALE_MS = Number(process.env.AGETOR_MONITOR_STALE_MS) || 60 * 60_000;

/** Recognises a Monitor `<event>` text as a TERMINAL event — the second half
 *  of `applyMonitorNotification`'s receipt rule alongside `<status>` (see
 *  the module header's "Monitors" section). Only `"timed out"` is verified
 *  live (`[Monitor timed out — re-arm if needed.]`); the other verbs are
 *  defensive, covering a TaskStop'd monitor's unverified shape — a false
 *  negative here just falls through to `checkMonitorCeiling`'s bounded
 *  backstop instead of a false-terminal misread settling a monitor that's
 *  still reporting real events.
 *
 *  Finding #2 (code review) — BOTH-ENDS anchored to the whole (trimmed)
 *  `<event>` text, not just a prefix match: the verified live shape is a
 *  single bracketed marker and nothing else
 *  (`[Monitor timed out — re-arm if needed.]`), so `^\[Monitor …\][^\]]*\]$`
 *  requires the marker to BE the entire event, allowing only trailing prose
 *  INSIDE the brackets (the verified shape's own "— re-arm if needed."). A
 *  bare prefix match (the old regex) would misread an ordinary, still-live
 *  monitor event that merely STARTS with a bracketed status-looking phrase
 *  (e.g. `[Monitor stopped] 3 failed, 1 passed` — real output quoting a log
 *  line) as terminal, latching `receiptSettled` on a row that's still very
 *  much alive and can never be resurrected afterward (receipt-settled rows
 *  never flip back, by design). A false NEGATIVE here is still safe (falls
 *  through to `checkMonitorCeiling`'s bounded backstop); a false POSITIVE
 *  under the old regex was not. */
const MONITOR_TERMINAL_EVENT_RE = /^\[Monitor (?:timed out|stopped|exited|ended|killed|finished)\b[^\]]*\]$/i;

/** Cap on `monitorPending` (the toolUseId -> {description,timeoutMs,persistent}
 *  map bridging a Monitor launch line to its immediate stub, see
 *  `scanLineForMonitorLaunch`). Mirrors `BG_SHELL_PENDING_MAX` exactly —
 *  entries are pruned on consumption by the stub half, so this only matters
 *  if a stub is ever lost; the oldest entry is evicted to make room once at
 *  the cap. */
const MONITOR_PENDING_MAX = 50;

/**
 * SSE sink, injected once by the orchestrator at startup (which owns the
 * subscriber fan-out via `emit`). Kept as an injected dependency rather than a
 * direct import to avoid a hard cycle and to leave the watcher unit-testable
 * (DB-only) when no emitter is registered.
 */
let emitFn: ((e: RunEvent) => void) | null = null;
/** Returns the previously-registered sink. `bun test` shares one process across
 *  every test file, so a test that installs a spy here must put the real one
 *  back — otherwise it silently un-wires the orchestrator for every file that
 *  runs after it. Production ignores the return value. */
export function setSubagentEmitter(
  fn: ((e: RunEvent) => void) | null,
): ((e: RunEvent) => void) | null {
  const prev = emitFn;
  emitFn = fn;
  return prev;
}

/**
 * Settle hook, injected once by the orchestrator at startup. Fired whenever a
 * subagent transitions to a terminal state so the orchestrator can re-check
 * its "still holding this task in `running`?" predicate without this module
 * importing orchestrator.ts (same cycle-avoidance rationale as `emitFn`
 * above). The predicate itself lives on the orchestrator side — this module
 * only signals "something changed for taskId," never decides what to do.
 */
/** The hook may be async (the orchestrator's release reads and writes the
 *  database); every caller here awaits it, so a release lands before the
 *  settle that triggered it is over. */
type SubagentSettleHook = (taskId: string) => unknown;
let settleFn: SubagentSettleHook | null = null;
/** Returns the previously-registered hook, for the same save/restore reason as
 *  `setSubagentEmitter`: nulling this in a test's `afterEach` strands every
 *  later test file with no release path, so a held task never reaches `review`. */
export function setSubagentSettleHook(
  fn: SubagentSettleHook | null,
): SubagentSettleHook | null {
  const prev = settleFn;
  settleFn = fn;
  return prev;
}

/**
 * Whether the SDK's own background-task list decides when this task's background work has ended (a Claude task on an
 * agent host: `claude-sdk-driver.ts`). Plan §3.4 / §7.8: for such a task NO clock of this module ends a row. The
 * 10-minute quiet-subagent, 30-minute background-shell and 60-minute monitor guesses exist for a screen that has no
 * better signal, and each one released a card whose command or agent was still working (T33 F-D). Rows stay as the
 * transcript says; the hold itself comes from the host's list (`orchestrator.ts` `backgroundAgentsHoldTask`).
 * Injected by the orchestrator (cycle avoidance, as for `emitFn`); null means no task is host-owned.
 */
let sdkOwnedTaskFn: ((taskId: string) => boolean) | null = null;
export function setSdkOwnedTaskPredicate(fn: ((taskId: string) => boolean) | null): ((taskId: string) => boolean) | null {
  const prev = sdkOwnedTaskFn;
  sdkOwnedTaskFn = fn;
  return prev;
}
function sdkOwned(taskId: string): boolean {
  try {
    return sdkOwnedTaskFn?.(taskId) === true;
  } catch {
    return false;
  }
}

/** Call the settle hook, never letting a throwing hook reach the poll timer
 *  (or any other caller in this file) — the hook runs orchestrator logic we
 *  don't control, and a bad release predicate must not take the tail down. */
async function fireSettle(taskId: string): Promise<void> {
  try {
    await settleFn?.(taskId);
  } catch (e) {
    console.error(`[claude-subagents] settle hook threw for task ${taskId}:`, e);
  }
}

/**
 * Parked-discovery hook, injected once by the orchestrator at startup. Fired
 * whenever this module notices a subagent that is (newly, or once again)
 * `running` — a fresh `discover()` insert, or an existing row flipping back
 * to running after a resumed background agent starts writing again. This is
 * the *opposite* direction from `settleFn`: that one says "something finished,
 * maybe release the hold"; this one says "something just started/resumed,
 * maybe pull the card back". Same cycle-avoidance rationale as `emitFn` /
 * `settleFn` — the pull-back policy (only from `review`, never from
 * `done`/`blocked`/`ready`) lives on the orchestrator side. This module only
 * signals "a subagent is running for taskId," never decides what to do.
 */
/** May be async (the orchestrator's pull-back reads and writes the database);
 *  every caller here awaits it. */
type ParkedDiscoveryHandler = (taskId: string) => unknown;
let parkedDiscoveryFn: ParkedDiscoveryHandler | null = null;
/** Returns the previously-registered hook, for the same save/restore reason as
 *  `setSubagentEmitter`/`setSubagentSettleHook`: a test that installs a spy
 *  here must put the real one back in `afterEach`, or every later test file
 *  loses the pull-back wiring. */
export function setParkedDiscoveryHandler(
  fn: ParkedDiscoveryHandler | null,
): ParkedDiscoveryHandler | null {
  const prev = parkedDiscoveryFn;
  parkedDiscoveryFn = fn;
  return prev;
}

/** Call the parked-discovery hook, never letting a throwing hook reach the
 *  poll timer — mirrors `fireSettle`'s posture. */
async function fireParkedDiscovery(taskId: string): Promise<void> {
  try {
    await parkedDiscoveryFn?.(taskId);
  } catch (e) {
    console.error(`[claude-subagents] parked-discovery hook threw for task ${taskId}:`, e);
  }
}

interface SubagentMeta {
  agentType: string | null;
  description: string | null;
  spawnDepth: number;
  /** The parent `Agent` tool_use id — the correlation key for
   *  `scanLineForToolResult`. Not parsed by earlier builds, so a pre-fix row
   *  has this NULL in the DB even though the sidecar itself carries it; the
   *  rehydration loop below re-reads the sidecar to backfill it. */
  toolUseId: string | null;
}

/** Read & parse `agent-<id>.meta.json`. Tolerates absence / malformed JSON —
 *  the transcript is the source of truth; the sidecar is just a nicer label
 *  (except `toolUseId`, which has no transcript equivalent — it's the only
 *  place the tool_result correlation key exists on disk). */
async function readMeta(dir: string, id: string, allowedRoot: string): Promise<SubagentMeta> {
  try {
    // The sidecar is read and parsed in the transcript worker (the handler
    // validates `dir` under `allowedRoot`, caps the size and defaults on any
    // failure), so the main thread never touches the file.
    return await getTranscriptClient().readMeta(dir, id, allowedRoot);
  } catch {
    return { agentType: null, description: null, spawnDepth: 1, toolUseId: null };
  }
}

/** One chunk the mapper produced for a tailed line, waiting to be inserted. */
interface PendingChunk {
  stream: RunEvent["stream"];
  data: string;
  lineUuid: string | null;
}

type ChunkSink = Parameters<typeof mapParsedEventToChunks>[1];

/** The mapper step for one already-parsed transcript line: exactly what
 *  `mapJsonlEventToChunks(rawLine, ...)` did (it parsed the raw line itself),
 *  minus the `JSON.parse`, which the transcript worker already did. */
function mapTailedLine(
  pl: ParsedLine,
  onChunk: ChunkSink,
  includeUuidForApiError: boolean,
  lastPermissionMode: string | null,
): { endOfTurn: boolean } {
  if (pl.error !== undefined) {
    onChunk("stderr", `jsonl parse error: ${pl.error}`);
    return { endOfTurn: false };
  }
  // A literal `null` line has nothing to map (the old path threw on it and
  // aborted the pass).
  if (pl.parsed === null) return { endOfTurn: false };
  return mapParsedEventToChunks(
    pl.parsed as Parameters<typeof mapParsedEventToChunks>[0],
    onChunk,
    includeUuidForApiError,
    lastPermissionMode,
  );
}

/** Insert a chunk of a transcript's events with ONE `runs.appendEvents` call
 *  (one transaction, `INSERT OR IGNORE` dedup by line uuid) and send each saved
 *  row live, in id order, right after the insert (`appendAndEmit`).
 *
 *  A batch is all-or-nothing, so when it fails nothing was saved: the events
 *  are then inserted one by one, each failure costing only its own event (as
 *  the old per-event inserts did) instead of the whole chunk. Items without a
 *  line uuid have no dedup key, so a batch that committed but whose reply was
 *  lost could repeat them in that fallback; uuid-bearing items cannot repeat.
 *
 *  `live` runs the live sends (the only main-thread work in here), so the
 *  watcher can attribute them to its lag label while the inserts, which it only
 *  waits for, stay outside it. */
async function persistSubagentChunks(
  runId: string,
  taskId: string,
  subagentId: string,
  chunks: PendingChunk[],
  live: (send: () => void) => void,
): Promise<void> {
  if (chunks.length === 0) return;
  const toItems = (list: PendingChunk[]) =>
    list.map((c) => ({ stream: c.stream, data: c.data, lineUuid: c.lineUuid, subagentId }));
  const emitRows = (list: PendingChunk[], rows: Array<AppendedEvent | null>): void => {
    rows.forEach((row, i) => {
      const c = list[i];
      if (row && c) emitFn?.({ id: row.id, runId, taskId, stream: c.stream, data: c.data, ts: row.ts, subagentId });
    });
  };
  try {
    await appendAndEmit(
      runId,
      () => {
        if (injectedBatchFailures > 0) {
          injectedBatchFailures--;
          return Promise.reject(new Error("injected batch failure"));
        }
        return runs.appendEvents(runId, toItems(chunks));
      },
      (rows) => live(() => emitRows(chunks, rows)),
    );
    return;
  } catch (e) {
    console.error(`[claude-subagents] batch insert of ${chunks.length} events failed for ${subagentId}; retrying one by one:`, e);
  }
  let failed = 0;
  for (const c of chunks) {
    try {
      await appendAndEmit(runId, () => runs.appendEvents(runId, toItems([c])), (rows) => live(() => emitRows([c], rows)));
    } catch {
      failed++; // already logged by the queue
    }
  }
  if (failed > 0) console.error(`[claude-subagents] ${failed} of ${chunks.length} events for ${subagentId} could not be saved`);
}

// ── Transcript client ─────────────────────────────────────────────────────
// ONE client per core (a lazy module singleton): worker mode in production, in
// process under `bun test` (the client's own default). Every transcript read
// and every `JSON.parse` of a transcript line goes through it, so neither runs
// on the main thread. See transcript-client.ts for the wire contract.
let transcriptClient: TranscriptClient | null = null;
function getTranscriptClient(): TranscriptClient {
  transcriptClient ??= createTranscriptClient({ workerFactory: transcriptWorkerFactory });
  return transcriptClient;
}

/** Read bytes appended to a file since `offset`. Sync (like the main stream's
 *  `flushSync`) — keeps the per-tick body simple and ordered.
 *
 *  `maxBytes` (review fix R4, optional): clamps how much of the delta a
 *  single call reads. Omitted by every caller except `tailBgShells` — those
 *  callers keep reading the full delta in one shot, byte-identical to before
 *  this fix. When passed and the available delta exceeds it, only `maxBytes`
 *  bytes are read and `next` advances by that much instead of jumping to
 *  `st.size`, so the caller's own offset naturally resumes mid-file on the
 *  next call and the remainder drains over subsequent ticks. */
function readAppendedSync(
  filePath: string,
  offset: number,
  maxBytes?: number,
): { text: string; next: number } {
  let st;
  try { st = statSync(filePath); } catch { return { text: "", next: offset }; }
  // Non-file (in practice: a directory) reads as "nothing appended" instead of
  // throwing EISDIR out of `readSync` — which, being outside this function's
  // catch, would abort the caller's whole tail/cycle pass. The only path that
  // can hand us a directory is a workflow CONTAINER row's `sourcePath`
  // (`transcriptDir`), which is deliberately kept out of the `files` map — so
  // this guard exists to make that hazard structurally impossible rather than
  // convention-dependent, including on a rollback to a build whose
  // `toSubagent` coerced container rows into ordinary subagent rows.
  if (!st.isFile()) return { text: "", next: offset };
  if (st.size <= offset) return { text: "", next: offset };
  let len = st.size - offset;
  if (maxBytes !== undefined && len > maxBytes) len = maxBytes;
  const buf = Buffer.alloc(len);
  let fd;
  try { fd = openReadNoFollow(filePath); } catch { return { text: "", next: offset }; }
  try {
    readSync(fd, buf, 0, len, offset);
  } finally {
    closeSync(fd);
  }
  // `offset + len` rather than `st.size`: identical value when the read
  // wasn't clamped (every existing caller), but the correct partial cursor
  // when it was.
  return { text: buf.toString("utf8"), next: offset + len };
}

/** Read `[start, end)` of an open file. Returns fewer bytes than asked when the
 *  file shrank since it was stat'd (a short read means EOF moved). */
function readRangeSync(fd: number, start: number, end: number): Buffer {
  const buf = Buffer.allocUnsafe(end - start);
  let got = 0;
  while (got < buf.length) {
    const n = readSync(fd, buf, got, buf.length - got, start + got);
    if (n === 0) break;
    got += n;
  }
  return got < buf.length ? buf.subarray(0, got) : buf;
}

/** The line-oriented sibling of `readAppendedSync` that the JSONL tails use:
 *  reads at most ~`chunkBytes` of what was appended since `offset` and returns
 *  only its COMPLETE lines.
 *
 *  • `next` is the offset just past the last `\n` read — a trailing partial
 *    line (claude mid-write, or a chunk boundary cutting a line) is left for
 *    the next call, exactly like the old "pop the tail, rewind by its length"
 *    idiom. The cut is made on the BYTE buffer (`0x0a` never occurs inside a
 *    multi-byte UTF-8 sequence) and only complete lines are decoded, so a
 *    chunk boundary that splits a character can never skew the cursor.
 *  • A single line longer than `chunkBytes` still makes progress: when a
 *    clamped read holds no newline the read keeps growing, chunk by chunk,
 *    until one turns up or EOF is reached (where the line is a genuine partial
 *    and nothing is returned, as today).
 *  • `more` is true when bytes past what this call read were already on disk
 *    at the stat — the caller should call again for them (immediately, or in a
 *    later cooperative slice).
 *
 *  Never throws: a file that is missing, not a regular file, unreadable, or
 *  truncated mid-read reads as "nothing (more) appended". */
function readAppendedLinesSync(
  filePath: string,
  offset: number,
  chunkBytes: number,
): { lines: string[]; next: number; more: boolean } {
  const none = { lines: [] as string[], next: offset, more: false };
  let st;
  try { st = statSync(filePath); } catch { return none; }
  // Same non-file guard as `readAppendedSync` (a directory `sourcePath`).
  if (!st.isFile() || st.size <= offset) return none;
  let fd;
  try { fd = openReadNoFollow(filePath); } catch { return none; }
  try {
    let size = st.size;
    let end = offset;
    let lastNewline = -1; // absolute file position of the last `\n` read
    const parts: Buffer[] = [];
    while (end < size) {
      const want = Math.min(size, end + chunkBytes);
      const part = readRangeSync(fd, end, want);
      if (part.length < want - end) size = end + part.length; // shrank under us
      const nl = part.lastIndexOf(0x0a);
      if (nl !== -1) lastNewline = end + nl;
      parts.push(part);
      end += part.length;
      if (lastNewline !== -1) break;
    }
    if (lastNewline === -1) return none;
    const buf = parts.length === 1 ? parts[0]! : Buffer.concat(parts, end - offset);
    // Excludes the final `\n`, so `split` yields no trailing empty element.
    const lines = buf.subarray(0, lastNewline - offset).toString("utf8").split("\n");
    return { lines, next: lastNewline + 1, more: end < size };
  } catch {
    return none;
  } finally {
    closeSync(fd);
  }
}

interface FileState {
  subagentId: string;
  /** Which flavour of row this file backs — `"subagent"` for a classic
   *  in-session sub-agent, `"workflow_agent"` for one agent of a `/workflow`
   *  run (a file under `subagents/workflows/<wf_runId>/`). Rehydrated rows
   *  carry whatever the DB recorded, so an older `"bg_session"` row keeps its
   *  kind instead of silently being rewritten to `"subagent"`. Workflow
   *  CONTAINER rows never appear here — they're directories, not transcripts
   *  (see `WorkflowState`). */
  parentKind: Subagent["parentKind"];
  /** Parent run the events attach to — captured at discovery, then stable. */
  runId: string;
  /** Byte cursor into the subagent JSONL. */
  offset: number;
  /** Source file size at the moment this `FileState` was created — 0 for a
   *  freshly-discovered file (all its bytes are new by definition), else the
   *  size at attach/rehydration time. `tailFile`'s flip-back block (status →
   *  `running`, `toolUseId` retirement, `started` re-emit) only runs for a
   *  batch whose *starting* offset is at/beyond this floor — see the module
   *  header. Never mutated after creation: as `fs.offset` advances past it on
   *  its own, later batches naturally satisfy the floor without this needing
   *  to move. */
  replayFloor: number;
  /** Line uuids already dispatched (dedup; seeded from DB on reattach). */
  seen: Set<string>;
  /** Whether we've observed an assistant end_turn — gate for done-detection. */
  sawEndOfTurn: boolean;
  /** `Date.now()` of the last byte we read — the idle clock for done-detection. */
  lastAppendAt: number;
  status: SubagentStatus;
  /** Set once the transcript worker's refusal of `sourcePath` was logged (and the
   *  row settled); keeps the log to one line per row. */
  refusalLogged?: boolean;
  sourcePath: string;
  agentType: string | null;
  description: string | null;
  spawnDepth: number;
  startedAt: number;
  endedAt: number | null;
  /** The parent `Agent` tool_use id — the correlation key `scanLineForToolResult`
   *  matches against `tool_result` blocks in the main session JSONL. Null until
   *  discovery (or rehydration backfill) finds one in the meta sidecar. */
  toolUseId: string | null;
  /** Set when `status` was flipped to `failed` via the api-error path (below),
   *  cleared the next time this row flips back to `running` (a resumed
   *  background agent appending after the abort). Distinguishes an
   *  api-errored row from an ordinary `completed` one in the "flip back to
   *  running" block, which otherwise retires `toolUseId` unconditionally —
   *  see that block for why an api-errored row must NOT lose it. */
  apiErrored: boolean;
  /** Fix 13 — mirrors `apiErrored`'s latch, but for the W4 staleness backstop
   *  (`checkStale`) instead of the api-error path. Set when THIS row was
   *  settled `completed` by `checkStale` (not `checkDone`, not a receipt, not
   *  a real `tool_result`), cleared the next time the row flips back to
   *  `running`. Distinguishes a stale-settled row from an ordinary
   *  end-of-turn-settled one in the "flip back to running" block: a
   *  stale-settled SYNCHRONOUS subagent's `toolUseId` is its only remaining
   *  fallback settle signal (the same reasoning `apiErrored` documents above),
   *  so retiring it on a later resume would strand the row `running` again if
   *  that resume also loses its terminal end_turn line. Defaults `false`;
   *  never rehydrated from the DB (not persisted) — unlike `apiErrored`,
   *  `checkStale`'s settle shares the ordinary `"completed"` status with every
   *  other settle path, so there is no way to reconstruct this latch from the
   *  DB row alone on reattach. */
  staleSettled: boolean;
  /** Fix 4 — set when this row was settled via an AUTHORITATIVE receipt (a
   *  `<task-notification>` in `scanLineForTaskNotification`, or a workflow
   *  journal `result` line in `tailJournals`) rather than an inferred signal
   *  (`checkDone`'s end-of-turn idle, `checkStale`'s staleness backstop, or a
   *  real `tool_result` in `scanLineForToolResult`). Threaded in via
   *  `settleSubagentById`'s `source` param → `settleSubagent` →
   *  `SubagentWatcherHandle.syncSettled`. Once set, `tailFile`'s flip-back
   *  block only resurrects the row for a genuinely new `user` line (a fresh
   *  prompt to a resumed agent) — a trailing `assistant`/`attachment` flush
   *  that lands after the receipt must NOT resurrect it, since the harness
   *  receipt is authoritative and claude never continues a finished agent
   *  without a new user turn (see the module header). Cleared on any flip
   *  back to running. Defaults `false`; never rehydrated from the DB (not
   *  persisted) — mirrors `isAsync`/`staleSettled`'s posture, and closing the
   *  live trailing-flush race only matters for rows this SAME watcher
   *  instance settled, since a rehydrated row is already protected by its
   *  `replayFloor`. */
  receiptSettled: boolean;
  /** Set once `scanLineForToolResult` recognises this row's `tool_result` as
   *  the immediate `async_launched` launch stub rather than a real
   *  completion (see the module header's stub-guard paragraph). Informational
   *  only — nothing branches on it besides the guard that sets it — but kept
   *  on the row (rather than discarded) so a future signal that needs to
   *  distinguish "known-async" from "unknown" has it available without
   *  re-deriving it from the transcript. Defaults `false`; never rehydrated
   *  from the DB (not persisted) — a reattach re-derives it the next time the
   *  stub line replays, which is harmless since the guard is idempotent. */
  isAsync: boolean;
  /** Latest mode-bearing (`system`/`permission-mode`) event seen for this
   *  subagent, passed to `mapJsonlEventToChunks` so it can suppress a
   *  same-mode repeat — same emit-on-change scheme as the main stream's
   *  `SessionState.permissionMode`. Always starts `null` (never rehydrated
   *  from the DB — nothing persists it), so reattach may re-emit one
   *  redundant chip for an already-known mode; that's a one-time echo, not
   *  the per-turn spam this exists to fix. */
  lastPermissionMode: string | null;
}

/** A resumable unit of watcher work (the seed, the first cycle). `step` runs
 *  until `performance.now()` reaches `deadlineMs` — checked only AFTER each
 *  indivisible piece (a row, a read chunk, a batch of lines) so every call makes
 *  progress — and returns `true` once the job is complete. `Infinity` drains it
 *  in one synchronous call (the `manual`-mode path). */
interface CoopJob {
  step(deadlineMs: number): Promise<boolean>;
}

/** Work budget of one cooperative slice before the job yields to the event
 *  loop. Well under the 100 ms main-thread-block bar the restore work is held
 *  to; the real bound is "one row / one read chunk past the deadline". */
const JOB_SLICE_MS = 20;

/** Lines of the main-JSONL scan processed between deadline checks. */
const MAIN_SCAN_LINES_PER_CHECK = 32;
/** How many passes in a row re-read a main-JSONL chunk that had a failing line
 *  before the scan moves past it. Passes that failed because the database
 *  worker was down do not count: the worker comes back, the line is fine. */
const MAIN_CHUNK_RETRIES = 5;
/** A `tool_use_id` value on a main-JSONL line (claude writes compact JSON; the
 *  optional spaces cost nothing). Ids are `toolu_…`: no quotes, no escapes. */
const TOOL_USE_ID_IN_LINE = /"tool_use_id"\s*:\s*"([^"]+)"/g;

/** Most bytes one read of a subagent transcript (`tailFile`) or of the main
 *  session JSONL (the main-signal scan) pulls in before its lines are
 *  dispatched — the granularity at which a job can yield MID-file.
 *
 *  64 KB, not 256 KB: a transcript read goes through the transcript worker,
 *  which returns the chunk's lines already `JSON.parse`d, and the main thread
 *  pays to deserialize that reply. A 256 KB reply of parsed lines cost 127–139
 *  ms of main-thread time under load (measured); 64 KB keeps one reply to a
 *  few ms, so the deadline check between chunks is what bounds a slice. A
 *  single line longer than this is still read whole (and one over the worker's
 *  per-line cap is skipped, see `dispatchTailedLines`). */
const TAIL_READ_CHUNK_BYTES = 64 * 1024;

/** Live values of the two knobs above that tests may shrink (`__forTest`). */
let readChunkBytes = TAIL_READ_CHUNK_BYTES;
let jobSliceMs = JOB_SLICE_MS;

/** Test seam: how many upcoming batch inserts to fail (see `__forTest`). */
let injectedBatchFailures = 0;

/** Pass counters (tests): how many passes of each kind ran, and the most that
 *  ever ran at once (the contract is one per watcher). */
const passStatsState = { counts: { first: 0, steady: 0 }, active: 0, maxActive: 0 };
/** Bytes of main JSONL the scans have read, for tests (`__forTest`). */
let mainScanBytesRead = 0;

/** Test-only seams. `setReadChunkBytes` shrinks the transcript / main-JSONL
 *  read chunk so a small fixture spans many chunks; `setJobSliceMs(0)` makes
 *  every cooperative slice stop after one indivisible piece of work, so a test
 *  can observe the job between pieces deterministically. `null` restores the
 *  production value. Read at use time — affects watchers already attached. */
export const __forTest = {
  /** Counters of the passes run since the last `resetPassStats`. `maxActive`
   *  is the highest number of passes running at the same instant across ALL
   *  watchers, so a test with one watcher expects at most 1. */
  passStats(): { first: number; steady: number; maxActive: number } {
    return { ...passStatsState.counts, maxActive: passStatsState.maxActive };
  },
  /** Make the next `n` batch inserts of a transcript chunk fail, to prove the
   *  one-by-one fallback neither drops nor duplicates events. */
  failNextBatchInserts(n: number): void {
    injectedBatchFailures = n;
  },
  resetPassStats(): void {
    passStatsState.counts = { first: 0, steady: 0 };
    passStatsState.maxActive = passStatsState.active;
  },
  /** Replace the module's transcript client (tests: an in-process or fake
   *  client); `null` drops it so the next read builds the default one. */
  setTranscriptClient(client: TranscriptClient | null): void {
    transcriptClient = client;
  },
  setReadChunkBytes(bytes: number | null): void {
    readChunkBytes = bytes === null ? TAIL_READ_CHUNK_BYTES : Math.max(1, Math.floor(bytes));
  },
  setJobSliceMs(ms: number | null): void {
    jobSliceMs = ms === null ? JOB_SLICE_MS : Math.max(0, ms);
  },
  /** Bytes of main JSONL read by every watcher's scan since the last reset. */
  mainScanBytesRead(): number {
    return mainScanBytesRead;
  },
  resetMainScanBytesRead(): void {
    mainScanBytesRead = 0;
  },
  callsOutsideLagLabel<M extends object>(m: M, wrap: <T>(p: Promise<T>) => Promise<T>): M {
    return callsOutsideLagLabel(m, wrap);
  },
};

/** Let timers, I/O and every other task's requests run before the next slice.
 *  `setImmediate` (check phase) rather than a microtask or `setTimeout(0)`: a
 *  microtask would not yield at all, and a timer adds a >=1 ms floor per slice. */
function yieldToLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

export interface SubagentWatcherHandle {
  /** Resolves once the watcher has finished SEEDING (rehydrating every
   *  subagent row the task already had into its in-memory maps, plus the
   *  replay-window clamp that follows) — the point after which `hasMonitor` /
   *  `syncSettled` / `applyMonitorNotification` see the task's full state and
   *  the first poll cycle may begin. `attachSubagentWatcher` returns the
   *  handle SYNCHRONOUSLY and seeds cooperatively in the background (see the
   *  job model comment inside it); callers that used to rely on "files are
   *  populated when attach returns" (the claude spawn's `ready` status,
   *  the boot held-task re-arm) await this instead.
   *  Never rejects — a seeding error is logged and still resolves; `detach()`
   *  mid-seed resolves it too. Already-resolved in `manual` mode (the seed
   *  runs synchronously inside attach there) and for the disabled stub. */
  readonly ready: Promise<void>;
  /** Resolves once the seed AND the whole first poll cycle (the offset-0
   *  replay of every known transcript, the journals, the main-JSONL scan and
   *  the done/stale/ceiling checks) have finished and the steady-state `tick`
   *  has been armed. Strictly later than `ready` (the first cycle starts
   *  `FAST_POLL_MS` after the seed, as the first tick always did). Never
   *  rejects; `detach()` resolves it too. In `manual` mode it resolves when
   *  the first `pump()` has run. */
  readonly settled: Promise<void>;
  detach(): void;
  /** Run a single discover → tail → done-check cycle synchronously, without
   *  touching the poll schedule. Production never calls this (the timer drives
   *  it); tests use it with an injected `now` to exercise the watcher
   *  deterministically instead of waiting on real timers.
   *
   *  Job-model contract: in `manual` mode the first `pump()` also drains the
   *  pending first-cycle job synchronously (the seed already ran inside
   *  attach), so it produces exactly what the old first cycle did. In
   *  production a `pump()` is a NO-OP while the seed / first cycle is still
   *  pending (until `settled`): those jobs own the watcher's state and a
   *  synchronous cycle would race them. The only production caller,
   *  `pumpWatcherForHoldCheck`, fires ~`END_TURN_IDLE_FIRE_MS` after an
   *  end_turn. On a small task the first cycle is done well before that, but
   *  on a large one it is not short — a 208-subagent task measured 2.4–2.5 s
   *  from attach to `settled` — so a turn that ends inside that window gets a
   *  no-op pump: the hold check then reads only the rows already in the DB,
   *  and a background agent launched in the turn's closing moments that the
   *  first cycle has not discovered yet can let the card flip to `review`,
   *  to be pulled back by the orchestrator's `pullBackParkedTask` once the
   *  first cycle (or a later tick) registers the row — the same visible
   *  bounce the pump exists to avoid, confined to that start-up window. */
  pump(now?: number): Promise<void>;
  /** Reflect an externally-driven settle (see `settleSubagentById`) into this
   *  watcher's in-memory `FileState`, if it's tracking `id` — a no-op
   *  otherwise. The DB write already happened before this is called; this
   *  just keeps the tailer's resume-detection (`tailFile`'s
   *  `fs.status !== "running"` check) and `checkDone`'s idle-detection from
   *  re-deriving a status the external settle already decided, which would
   *  otherwise re-fire a duplicate lifecycle/settle signal on the next tick.
   *  `source` (fix 4) — when `"receipt"`, latches `FileState.receiptSettled`
   *  so `tailFile`'s flip-back narrows to user-line-only resurrection for this
   *  row; omitted/`"inferred"` leaves the row's existing flippability alone. */
  syncSettled(id: string, status: SubagentStatus, endedAt: number, source?: "receipt" | "inferred"): void;
  /** The status this watcher holds in memory for `id`, or null when it does
   *  not track it. */
  trackedStatus(id: string): SubagentStatus | null;
  /** Every id this watcher holds as `running`. */
  runningIds(): string[];
  /** True while the row of `id` still has to be written from memory (its last
   *  write failed), so memory and the database may disagree. */
  owesRow(id: string): boolean;
  /** Write the row of `id` from memory on the next pass, and on every pass
   *  after it until the write lands. A no-op for an id it does not track. */
  oweRow(id: string): void;
  /** Counts this watcher's row writes of `id`, one at the start and one at the
   *  end of each: odd while one is in flight. A settle made outside the watcher
   *  compares it before and after, since such a write may have put back the
   *  status it replaced (`settleSubagent`). */
  rowWrites(id: string): number;
  /** True when this watcher currently tracks `id` in its own `monitors` map
   *  (running or already settled) — used by `handleBackgroundTaskNotification`
   *  to decide whether to delegate to `applyMonitorNotification` below (the
   *  live, in-memory path) or fall back to the DB-only
   *  `applyMonitorNotificationForRow` for a watcher that doesn't (yet) know
   *  this id. */
  hasMonitor(id: string): boolean;
  /** Apply a Monitor task-notification's `body` for `id` through this
   *  watcher's own tracked state — see the module header's "Monitors"
   *  section for the terminal-vs-activity rule. Only meaningful when
   *  `hasMonitor(id)` is true; a harmless no-op returning `false` otherwise
   *  (production never calls it in that case — `handleBackgroundTaskNotification`
   *  checks `hasMonitor` first — but tests may call it directly).
   *  `lineTimestampMs` (finding #5) is the enclosing JSONL line's own
   *  `timestamp` as epoch ms — the restart-safe scan reads it off the raw
   *  line, the live dispatch forwards the one the session tailer parsed — so both
   *  paths bucket the same event under the same dedup key; `undefined`/
   *  `null` falls back to the hash-only key. */
  applyMonitorNotification(id: string, body: string, lineTimestampMs?: number | null): Promise<boolean>;
  /** True when this watcher tracks AT LEAST ONE monitor at all (running or
   *  already settled) — finding #8 (code review): lets
   *  `handleBackgroundTaskNotification` skip its `subagents.get(id)` DB probe
   *  entirely when an attached watcher confidently reports it tracks NO
   *  monitors for this task, since an id it fired a background-task
   *  notification for can only be a monitor row if some monitor exists for
   *  this task in the first place. Cheaper and coarser than `hasMonitor(id)`
   *  — a `true` here does NOT imply `hasMonitor(id)` is also true. Also
   *  `true` while the cooperative seed is still running: the `monitors` map
   *  is incomplete until then, so "none" can't be claimed and the caller
   *  must pay the DB probe (otherwise a mid-seed activity notification for a
   *  not-yet-seeded monitor would take the receipt shortcut and close it). */
  hasAnyMonitor(): boolean;
}

/** One live watcher per task, tops — a second `attachSubagentWatcher` for the
 *  same taskId (e.g. a boot re-arm racing a fresh spawn)
 *  would otherwise leave two timers tailing the same files with independent
 *  offsets, double-emitting everything. Keyed here instead of trusting every
 *  call site to remember to detach its previous handle first. */
const watchers = new Map<string, SubagentWatcherHandle>();

/** Detach whatever watcher is currently registered for a task, if any — a
 *  no-op when there isn't one (no live watcher, or it already detached
 *  itself). Exported so a caller can release a task's watcher without
 *  starting a replacement (e.g. session teardown). */
export function detachWatcherFor(taskId: string): void {
  watchers.get(taskId)?.detach();
}

/** The run a newly-discovered subagent should attach its events to: the task's
 *  current run if one is live, else its most recent run. `task.runId` survives
 *  the resolve-to-`review` transition, so this is reliably set while the
 *  session is alive — but fall back defensively. */
async function resolveRunId(taskId: string): Promise<string | null> {
  const t = await tasks.get(taskId);
  if (t?.runId) return t.runId;
  return (await runs.listForTask(taskId))[0]?.id ?? null;
}

function toSubagentShape(fs: FileState, taskId: string): Subagent {
  return {
    id: fs.subagentId,
    taskId,
    runId: fs.runId,
    parentKind: fs.parentKind,
    agentType: fs.agentType,
    description: fs.description,
    spawnDepth: fs.spawnDepth,
    sourcePath: fs.sourcePath,
    toolUseId: fs.toolUseId,
    status: fs.status,
    startedAt: fs.startedAt,
    endedAt: fs.endedAt,
  };
}

/**
 * In-memory twin of a workflow CONTAINER row. Deliberately NOT a `FileState`:
 * nothing about a container is tailed — its `dir` is a directory, and handing
 * it to `readAppendedSync` would throw EISDIR out of the tail and abort the
 * whole cycle. It exists so the watcher can (a) keep the poll on the fast tier
 * while a workflow is live, (b) recognise the completion notification's
 * `<task-id>` as one of *its* workflows rather than settling arbitrary ids,
 * and (c) label freshly-discovered agent rows with the workflow's name.
 */
interface WorkflowState {
  /** Container row PK — claude's harness taskId for the workflow, which is
   *  also the `<task-id>` its completion notification carries. */
  id: string;
  /** `toolUseResult.transcriptDir` — the container row's `sourcePath`, and the
   *  directory prefix the cascade matches agent rows against. */
  dir: string;
  description: string | null;
  runId: string;
  status: SubagentStatus;
  startedAt: number;
  endedAt: number | null;
  /** The launching Workflow `tool_use` id. Metadata only — see
   *  `registerWorkflowContainer` for why it can never settle this row. */
  toolUseId: string | null;
}

/**
 * Is `filePath` inside `dir`? Both sides are `path.resolve`d first because they
 * come from different producers — a container's dir is claude's own
 * `transcriptDir` string, while agent paths are built here with `path.join` —
 * and those can disagree on symlinked or non-normalised roots (`/tmp` vs
 * `/private/tmp` on macOS, `~` symlinked homes, a trailing `.`). The explicit
 * separator suffix keeps a sibling dir whose name merely starts the same
 * (`…/wf_1` vs `…/wf_12`) from matching.
 */
function isInsideDir(filePath: string, dir: string): boolean {
  const resolved = path.resolve(dir);
  const prefix = resolved.endsWith(path.sep) ? resolved : resolved + path.sep;
  return path.resolve(filePath).startsWith(prefix);
}

function toWorkflowShape(w: WorkflowState, taskId: string): Subagent {
  return {
    id: w.id,
    taskId,
    runId: w.runId,
    parentKind: "workflow",
    agentType: "workflow",
    description: w.description,
    spawnDepth: 1,
    sourcePath: w.dir,
    toolUseId: w.toolUseId,
    status: w.status,
    startedAt: w.startedAt,
    endedAt: w.endedAt,
  };
}

/**
 * In-memory twin of a tracked background shell row (`Bash(run_in_background:
 * true)` — see the module header's "Background shells" section). Deliberately
 * NOT a `FileState`: the shell's output file is a raw stdout/stderr redirect,
 * not a JSONL transcript, so none of the FileState machinery (uuid dedup,
 * end_turn detection, the `mapJsonlEventToChunks` mapper) applies to it —
 * mirrors `WorkflowState`'s "own map, never `files`" posture for the same
 * reason.
 */
interface BgShellState {
  /** = claude's `backgroundTaskId` — also the row PK, and the id BOTH the
   *  live orchestrator dispatch (`setBackgroundTaskSettledHandler` →
   *  `settleSubagentById`) and the restart-safe `<task-notification>` scan
   *  already key off unchanged. */
  id: string;
  runId: string;
  /** The launching Bash tool_use id. Kept for reference/debugging only —
   *  unlike `FileState.toolUseId`, nothing here correlates a SECOND
   *  `tool_result` against it: the completion notification (or the ceiling)
   *  is this row's settle signal, not a `scanLineForToolResult`-style scan.
   *  `null` only if a stub line ever arrives with no `tool_use_id` block
   *  (defensive — not expected on the verified live shape). */
  toolUseId: string | null;
  description: string | null;
  /** Bash `input.timeout` (ms) from the launch line, when the model set one.
   *  `null` after rehydration (not persisted — no column for it) or when the
   *  model never set one; either way `checkBgShellCeiling` falls back to
   *  `BG_SHELL_DEFAULT_TIMEOUT_MS`. */
  timeoutMs: number | null;
  /** Best-effort regex parse of the stub's human-readable content text.
   *  `null` on a parse miss — the row still exists and still holds the task,
   *  it just has no live tab content (see the module header — row creation
   *  must never depend on this parse succeeding). */
  outputPath: string | null;
  /** Byte cursor into `outputPath`. */
  offset: number;
  status: SubagentStatus;
  startedAt: number;
  endedAt: number | null;
  /** Review fix R1 — the ceiling's anchor, not just a write-side bookkeeping
   *  field. Seeded to `startedAt` at row creation and to the rehydration
   *  `attachedAt` on reattach (mirrors `FileState.lastAppendAt`'s own
   *  rehydration seed, for the same reason: a raw `0`/epoch value would make
   *  every reattached row instantly eligible for the ceiling), advanced by
   *  `tailBgShells` on every batch of new output bytes, and reset to "now" on
   *  a flip-back (the shell just proved it's alive again). `checkBgShellCeiling`
   *  reads this — never `startedAt` — to decide whether a `running` row has
   *  gone quiet long enough to infer completion: anchoring on immutable
   *  `startedAt` instead would settle an actively-writing shell the moment
   *  its total runtime crosses the ceiling and then flip it back on the very
   *  next output batch, oscillating settle↔flip-back roughly every poll tick
   *  for as long as the shell keeps writing. */
  lastAppendAt: number;
  /** Output-file offset at the moment `checkBgShellCeiling` inferred
   *  completion — the flip-back floor: further growth of the output file past
   *  this point means the shell was actually still alive. `null` when the row
   *  has never been ceiling-settled (still running, or settled some other
   *  way) — there is nothing to compare against, so flip-back is skipped. */
  settleFloor: number | null;
  /** Set once an AUTHORITATIVE completion notification settles this row —
   *  mirrors `FileState.receiptSettled`'s "harder to resurrect" posture. A
   *  receipt-settled shell never flips back on output growth (the harness
   *  already said it's over); only a ceiling-settled (inferred) one does. */
  receiptSettled: boolean;
}

function toBgShellShape(b: BgShellState, taskId: string): Subagent {
  return {
    id: b.id,
    taskId,
    runId: b.runId,
    parentKind: "bg_session",
    agentType: "shell",
    description: b.description,
    spawnDepth: 1,
    sourcePath: b.outputPath ?? "",
    toolUseId: b.toolUseId,
    status: b.status,
    startedAt: b.startedAt,
    endedAt: b.endedAt,
  };
}

/**
 * In-memory twin of a tracked Monitor row (see the module header's
 * "Monitors" section). Deliberately NOT a `FileState`, for the same reason
 * as `BgShellState`: a monitor has no transcript of its own — its whole
 * lifecycle lives in lines of the MAIN session JSONL — so none of
 * `FileState`'s uuid-dedup/end_turn-detection/mapper machinery applies.
 */
interface MonitorState {
  /** = the launch stub's `toolUseResult.taskId` — also the row PK, and the
   *  `<task-id>` every `<task-notification>` for this monitor carries. */
  id: string;
  runId: string;
  /** The launching Monitor tool_use id. Kept for reference/debugging only —
   *  mirrors `BgShellState.toolUseId`'s posture: nothing here correlates a
   *  SECOND `tool_result` against it, since a monitor's completion arrives
   *  as a `<task-notification>`, not a second tool_result. */
  toolUseId: string | null;
  description: string | null;
  /** Monitor `input.timeout_ms` from the launch line, when the model set
   *  one. `null` after rehydration (not persisted — no column for it) or
   *  when the monitor is `persistent` — either way `checkMonitorCeiling`
   *  falls back to the activity-anchored `MONITOR_DEFAULT_STALE_MS`. */
  timeoutMs: number | null;
  /** Monitor `input.persistent` from the launch line. `null` after
   *  rehydration (not persisted) — treated the same as `true` by
   *  `checkMonitorCeiling` (no known timeout to key a TIMED ceiling off). */
  persistent: boolean | null;
  status: SubagentStatus;
  startedAt: number;
  endedAt: number | null;
  /** The ceiling's anchor AND the flip-back gate's activity clock — bumped by
   *  `applyMonitorNotification`/`applyMonitorNotificationForRow` on every
   *  NON-terminal event, seeded to `startedAt` at row creation and to the
   *  rehydration `attachedAt` on reattach. `checkMonitorCeiling` reads this
   *  (never `startedAt`) for a PERSISTENT/rehydrated monitor's staleness
   *  check — mirrors `BgShellState.lastAppendAt`'s own rationale (review fix
   *  R1): anchoring on immutable `startedAt` would settle an actively-firing
   *  monitor the moment its total runtime crosses the threshold and then
   *  flip it right back on the very next event. */
  lastActivityAt: number;
  /** Set once `checkMonitorCeiling` infers completion from silence — the
   *  ONLY flip-back gate for a monitor (there is no output file to grow, so
   *  no per-tick `statSync` watch the way `checkBgShellCeiling` has;
   *  flip-back happens exactly once, reactively, inside
   *  `applyMonitorNotification` when a later event proves the row wrong).
   *  Cleared on that flip-back. */
  ceilingSettled: boolean;
  /** Set once an AUTHORITATIVE completion notification settles this row —
   *  mirrors `BgShellState.receiptSettled`'s "harder to resurrect" posture:
   *  a receipt-settled monitor can never flip back (the harness already
   *  said it's over); only a ceiling-settled (inferred) one can. */
  receiptSettled: boolean;
}

function toMonitorShape(m: MonitorState, taskId: string): Subagent {
  return {
    id: m.id,
    taskId,
    runId: m.runId,
    parentKind: "monitor",
    agentType: "monitor",
    description: m.description,
    spawnDepth: 1,
    // No transcript/output file of its own — mirrors a workflow container's
    // empty-content posture more than a bg shell's real output path.
    sourcePath: "",
    toolUseId: m.toolUseId,
    status: m.status,
    startedAt: m.startedAt,
    endedAt: m.endedAt,
  };
}

/** Small FNV-1a (32-bit) hash of a Monitor notification block's raw text —
 *  used only to build a stable dedup key (`monitor:<id>:<hash>`) for
 *  `runs.appendEvent`'s `line_uuid`. A monitor event legitimately arrives
 *  via TWO adjacent lines carrying byte-identical content (a
 *  `queue-operation` enqueue line and a synthetic `user`/`origin.kind:
 *  "task-notification"` line — see the module header), not just across a
 *  restart replay, so hashing the block's own text (rather than a
 *  line-offset the way `bgshell:<id>:<offset>` does) gives both occurrences
 *  of the SAME event the SAME key, letting the `(run_id, line_uuid)` partial
 *  unique index collapse them to one persisted row. Reimplemented locally
 *  (rather than imported) to keep this module's only cross-import from
 *  claude-transcript.ts (`mapJsonlEventToChunks`/`formatApiErrorDetail`)
 *  unchanged — mirrors `claude-transcript.ts`'s own `syntheticNotificationUuid`. */
function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5; // FNV-1a 32-bit offset basis
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193); // FNV-1a 32-bit prime
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Pull the `<task-notification>` block for `id` out of `body`. Tolerant of
 * the two shapes a caller may hand in: (1) one or more FULL
 * `<task-notification>…</task-notification>` blocks concatenated — the
 * shape `handleBackgroundTaskNotification`'s live caller hands in
 * (`taskNotificationContent` in claude-transcript.ts, which is the JSONL line's own
 * `content`/`message.content` string verbatim, wrapper tags included, and
 * can itself carry several notifications on one batched `queue-operation`
 * enqueue line); (2) an already-unwrapped SINGLE block's inner content —
 * what `scanLineForTaskNotification`'s own `matchAll` loop has already
 * sliced out (no wrapper tags at all) before it calls
 * `applyMonitorNotification`. Shape (1) is matched by regex; when NO
 * `<task-notification>` tag is found at all, `body` is shape (2) and is
 * returned as-is, trusting the caller's own id correlation. Returns `null`
 * only for a genuine shape-(1) miss — a multi-block body where none of the
 * blocks names `id`.
 */
function extractNotificationBlockForId(body: string, id: string): string | null {
  let sawAnyBlock = false;
  for (const nm of body.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
    sawAnyBlock = true;
    const inner = nm[1]!;
    const idMatch = /<task-id>([^<]+)<\/task-id>/.exec(inner);
    if (idMatch && idMatch[1]!.trim() === id) return inner;
  }
  if (sawAnyBlock) return null; // multi-block body, none named this id
  return body;
}

/** Parse a Monitor notification block (the inner content between
 *  `<task-notification>`/`</task-notification>`) into the two facts
 *  `applyMonitorNotification`/`applyMonitorNotificationForRow` need: whether
 *  it's TERMINAL (see `MONITOR_TERMINAL_EVENT_RE`'s doc and the module
 *  header's "Monitors" section for the exact rule) and its `<event>` text,
 *  if any, to persist onto the monitor's tab. Pure — no side effects, so
 *  both call sites (the live watcher path and the DB-only fallback) can
 *  share it without either owning the other's state. */
function parseMonitorNotificationBlock(block: string): { isTerminal: boolean; eventText: string | null } {
  const statusMatch = /<status>([^<]+)<\/status>/.exec(block);
  const statusRaw = statusMatch ? statusMatch[1]!.trim() : null;
  const eventMatch = /<event>([\s\S]*?)<\/event>/.exec(block);
  const eventText = eventMatch ? eventMatch[1]!.trim() : null;
  const isTerminal =
    (statusRaw !== null && TERMINAL_NOTIFICATION_STATUSES.has(statusRaw)) ||
    (eventText !== null && MONITOR_TERMINAL_EVENT_RE.test(eventText));
  return { isTerminal, eventText };
}

/**
 * Decode a `<task-notification>…</task-notification>` fragment that was cut
 * straight out of a RAW main-JSONL line (the restart-safe scan deliberately
 * never `JSON.parse`s whole lines) back into the string claude actually
 * wrote: the fragment is a substring of a JSON string literal, so wrapping
 * it in quotes and parsing it turns `\n` / `\"` escape sequences into the
 * real characters. The live path (the session tailer → `handleBackgroundTaskNotification`)
 * hands over the already-parsed payload, so without this the two paths would
 * hash different bytes for the same event — two `stdout` rows per event —
 * and the scan-persisted text would carry literal backslash-n sequences into
 * the tab. Falls back to the raw fragment if it somehow isn't a valid string
 * body (a cut boundary can only ever land on a literal tag, never inside an
 * escape, so this is defensive).
 */
function decodeJsonStringFragment(raw: string): string {
  if (!raw.includes("\\")) return raw; // nothing escaped — common for short tags-only bodies
  try {
    const decoded = JSON.parse(`"${raw}"`);
    return typeof decoded === "string" ? decoded : raw;
  } catch {
    return raw;
  }
}

/** Extract the top-level `timestamp` field from a raw main-JSONL line (both
 *  the `queue-operation` enqueue shape and the synthetic `user`/origin shape
 *  carry one verbatim — see the module header's "Monitors" section) WITHOUT
 *  a full `JSON.parse` — a cheap regex is enough since only
 *  `persistMonitorEvent`'s dedup bucket (finding #5) needs the value, and a
 *  wrong/missing match degrades gracefully to "no bucket" rather than a hard
 *  failure. The first `"timestamp":"…"` occurrence in the line is trusted to
 *  be the top-level field even though the `user`/origin shape places it
 *  AFTER `message`: the `<task-notification>` block lives inside a JSON
 *  string literal, so any `"timestamp":` text a monitored command echoed
 *  into an `<event>` is escaped (`\"timestamp\":`) on the raw line and can
 *  never satisfy this unescaped match. Returns `null` on no match
 *  or an unparseable value — never throws. */
function extractLineTimestampMs(line: string): number | null {
  const m = /"timestamp"\s*:\s*"([^"]+)"/.exec(line);
  if (!m) return null;
  const ms = Date.parse(m[1]!);
  return Number.isFinite(ms) ? ms : null;
}

/** Persist + emit one Monitor event line onto its own tab — shared by
 *  `applyMonitorNotification` (the live watcher path) and
 *  `applyMonitorNotificationForRow` (the DB-only fallback), so the exact
 *  same dedup/format rule applies regardless of which path a given
 *  notification is handled by. `runs.appendEvent`'s `INSERT OR IGNORE`
 *  result gates the `emitFn` call: a `null` result means this exact
 *  content (by key, not just by hash — see below) was already persisted —
 *  the duplicate enqueue/user line pair, a reattach replay, or the live path
 *  and this module's own `scanMainSignals` both reaching the same line — and
 *  re-emitting it to the live SSE stream on top of a DB-level no-op would
 *  show the same event twice in one session even though only one row was
 *  ever written. Returns whether this call actually inserted a NEW row
 *  (`false` for that same dedup no-op) — `applyMonitorNotificationForRow`'s
 *  watcher-less flip-back (finding #3(c)) needs this to tell a genuinely new
 *  event from a replayed one.
 *
 *  Finding #3(a) (code review) — `isTerminal` picks the line_uuid's PREFIX:
 *  a TERMINAL event gets `monitor:<id>:terminal:<hash>`, distinguishable
 *  from an ordinary event's `monitor:<id>:<hash>[:<bucket>]`. This is what
 *  lets rehydration (see the `parentKind === "monitor"` branch in
 *  `attachSubagentWatcher`) tell "this row's flip-back gate should be OPEN
 *  (settled only by the ceiling's guess)" from "CLOSED (settled by an
 *  authoritative receipt)" purely from `run_events` — no DB column needed —
 *  after a restart has thrown away the in-memory `receiptSettled` flag.
 *
 *  Finding #5 (code review) — an ORDINARY event's key additionally buckets
 *  by `lineTimestampMs` (the JSONL line's own `timestamp`, 10s granularity:
 *  `Math.floor(lineTimestampMs / 10_000)`) rather than hashing the block's
 *  text alone. A pure content-hash key (the original design) collapses TWO
 *  genuinely distinct occurrences of byte-identical event text (a monitored
 *  command legitimately reporting the exact same line twice, e.g. two
 *  consecutive `0 failed, 12 passed` heartbeats from a flaky watch loop)
 *  into one persisted row — silently dropping real activity. Bucketing lets
 *  a repeat more than ~10s later persist as its own row while still
 *  collapsing the SAME event's two adjacent lines (the `queue-operation`
 *  enqueue and the synthetic `user`/origin twin, which land within
 *  milliseconds of each other and so always share a bucket). Accepted
 *  trade-off, spelled out because it's asymmetric: an identical event
 *  repeated WITHIN the same 10s bucket still collapses to one row (rare
 *  enough at monitor-event cadence not to matter), and a twin whose two
 *  lines straddle a bucket boundary (a few-ms race right at a boundary)
 *  yields a harmless DUPLICATE line instead of collapsing — judged better
 *  than the alternative (a real repeat silently vanishing). Falls back to
 *  the hash-only key when `lineTimestampMs` is absent/unparseable
 *  (`undefined`/`null`). Both paths normally supply it — the restart-safe
 *  scan via `extractLineTimestampMs`, the live dispatch via the parsed
 *  line's own `timestamp` that the session tailer forwards through
 *  `handleBackgroundTaskNotification` — which is what keeps the two paths
 *  deriving the SAME key for the same line; the fallback exists only for a
 *  line with no parseable timestamp at all. */
async function persistMonitorEvent(
  runId: string,
  taskId: string,
  id: string,
  block: string,
  eventText: string,
  isTerminal: boolean,
  lineTimestampMs?: number | null,
): Promise<boolean> {
  const hasLineTs = typeof lineTimestampMs === "number" && Number.isFinite(lineTimestampMs);
  // Stamp the tab line, the stored row and the emitted frame with when claude
  // WROTE the notification, not when this scan happened to read it — a restart
  // replay or lookback catch-up would otherwise date every backlogged event to
  // the restart. The row stores `at` (not "now"), so the live frame and its
  // replayed/paged copy agree on `ts`.
  const at = hasLineTs ? lineTimestampMs! : Date.now();
  const text = `[${new Date(at).toISOString()}] ${eventText}\n`;
  const hash = fnv1aHex(block);
  const bucket = hasLineTs ? Math.floor(lineTimestampMs! / 10_000) : null;
  const lineUuid = isTerminal
    ? `monitor:${id}:terminal:${hash}`
    : bucket !== null
      ? `monitor:${id}:${hash}:${bucket}`
      : `monitor:${id}:${hash}`;
  let inserted: AppendedEvent | null;
  try {
    // The insert and its live send go through the per-run queue, so the frame
    // leaves in id order right after its row exists, however many flows are
    // appending to this run.
    inserted = await appendAndEmit(
      runId,
      () => runs.appendEvent(runId, "stdout", text, lineUuid, id, at),
      (row) => {
        if (row !== null) emitFn?.({ id: row.id, runId, taskId, stream: "stdout", data: text, ts: row.ts, subagentId: id });
      },
    );
  } catch (e) {
    // A throw here (the run row cascade-deleted out from under a live scan —
    // INSERT OR IGNORE does not cover a foreign-key failure) must cost one
    // event, not the rest of `scanMainSignals`'s batch: that loop's cursor
    // has already advanced past every line in the read, so an exception
    // escaping it would silently lose the later lines for good.
    console.error(`[claude-subagents] failed to persist monitor event for ${id}:`, e);
    return false;
  }
  return inserted !== null;
}

/**
 * DB-only fallback half of the monitor receipt rule, for
 * `handleBackgroundTaskNotification` when no watcher is attached to this
 * monitor's task (or the attached watcher's `monitors` map doesn't — yet —
 * know this id): a spawn/first-notification race, or a genuine coverage
 * gap. Mirrors `applyMonitorNotification`'s terminal-vs-activity logic, but
 * writes only what a bare DB row + its own `runId` allow — there is no
 * in-memory `MonitorState` here to bump `lastActivityAt`.
 *
 * A `running` row keeps the original, pre-finding-#3 behavior exactly: on
 * terminal, settle via `settleSubagentById`; on activity, persist the event
 * line and stop.
 *
 * Finding #3(c) (code review) — a NON-running row is no longer ignored
 * outright. Before this fix, flip-back was completely dead on this path: a
 * ceiling-settled row with no watcher attached (a restart mid-hold, or a
 * task whose watcher never got armed) could NEVER be proven wrong by a later
 * live event, because this function's old early return (`row.status !==
 * "running"`) discarded every notification for an already-settled row
 * outright. Now:
 *   - A TERMINAL body just re-persists the terminal line (idempotent via its
 *     `terminal:`-prefixed line_uuid — a replayed terminal receipt is a
 *     harmless no-op) and returns; the row is already settled, correctly.
 *   - A NON-terminal body persists the event (mirrors
 *     `applyMonitorNotification`'s "always persist, regardless of outcome"
 *     posture — the tab should show it either way), then flips the row back
 *     to `running` — but ONLY when ALL of: (0) the row is `completed` — the
 *     only status `checkMonitorCeiling`'s guess ever produces; an `orphaned`
 *     or otherwise-closed row stays closed, exactly as the rehydration
 *     branch treats those statuses; (1) this row has no authoritative
 *     terminal receipt already on record (a `monitor:<id>:terminal:*`
 *     line_uuid — mirrors `applyMonitorNotification`'s `!m.receiptSettled`
 *     gate: a receipt-settled row never resurrects, only a ceiling-settled
 *     one does), and (2) `persistMonitorEvent` reports this event as
 *     genuinely NEW (its `true` return) — a REPLAYED (already-persisted)
 *     body must never flip a row back, or every reattach/restart replaying
 *     the exact same trailing event would resurrect an already-correctly-
 *     settled row forever.
 */
async function applyMonitorNotificationForRow(row: Subagent, body: string, lineTimestampMs?: number | null): Promise<void> {
  // No `runId` at all — nowhere to persist the event line, regardless of
  // status. Mirrors every other kind's defensive posture in this file.
  if (!row.runId) return;
  const block = extractNotificationBlockForId(body, row.id);
  if (block === null) return;
  const { isTerminal, eventText } = parseMonitorNotificationBlock(block);

  if (row.status === "running") {
    if (eventText) await persistMonitorEvent(row.runId, row.taskId, row.id, block, eventText, isTerminal, lineTimestampMs);
    if (isTerminal) await settleSubagentById(row.id, "completed", "receipt");
    return;
  }

  // Non-running, no attached watcher — the flip-back half of finding #3(c).
  if (isTerminal) {
    if (eventText) await persistMonitorEvent(row.runId, row.taskId, row.id, block, eventText, isTerminal, lineTimestampMs);
    return;
  }
  if (!eventText) return;

  // The event always reaches the tab; whether it may ALSO resurrect the row
  // depends on how the row was closed. Only a `completed` row can have been
  // settled by the ceiling's guess — `orphaned` (session death, boot
  // reconciliation) and every other terminal status were closed by a path
  // that knows better than a stray later event, mirroring the rehydration
  // branch's "don't presume resurrectable" posture for those statuses.
  const isNew = await persistMonitorEvent(row.runId, row.taskId, row.id, block, eventText, isTerminal, lineTimestampMs);
  if (row.status !== "completed" || !isNew) return; // not a ceiling settle, or a replayed line
  if (await runs.hasLineUuidPrefixForSubagent(row.taskId, row.id, `monitor:${row.id}:terminal:`)) return; // receipt-closed — never resurrect

  await subagentsDb.setStatus(row.id, "running", null);
  emitLifecycleForRow({ ...row, status: "running", endedAt: null }, "started");
  await fireParkedDiscovery(row.taskId);
}

/** Same lifecycle-event shape `emitLifecycle` builds from a live `FileState`,
 *  but built straight off a DB row instead — needed for callers (like
 *  `orphanRunningSubagents` below) that fire for a task with no attached
 *  watcher, so there's no `FileState` closure to draw from. Defaults to
 *  `"finished"` because every pre-existing caller settles; workflow CONTAINER
 *  registration passes `"started"` (it has a DB row but, being
 *  directory-backed, no `FileState` to hand `emitLifecycle`). */
function emitLifecycleForRow(sub: Subagent, phase: "started" | "finished" = "finished"): void {
  const payload: SubagentEvent = { phase, subagent: sub };
  emitFn?.({
    runId: sub.runId ?? sub.id,
    taskId: sub.taskId,
    stream: "subagent",
    data: JSON.stringify(payload),
    ts: Date.now(),
    subagentId: sub.id,
  });
}

/**
 * True when any of this task's still-`running` subagents has written to its
 * transcript within the last `withinMs`. The turn-stall watchdog's veto: a
 * main JSONL going quiet while background agents are actively working is
 * normal (the parent turn is just waiting on them), not a wedge. Cheap —
 * one `statSync` per running row, and only consulted once the main JSONL is
 * already past the stall threshold (the rare tick). A row whose file/dir
 * can't be stat'ed counts as not-fresh rather than throwing.
 */
export async function subagentActivityWithin(taskId: string, withinMs: number): Promise<boolean> {
  let rows: Subagent[];
  try {
    rows = await subagentsDb.listForTask(taskId);
  } catch {
    return false;
  }
  const now = Date.now();
  for (const row of rows) {
    if (row.status !== "running" || !row.sourcePath || row.parentKind === "opencode_subagent" || row.sourcePath.startsWith("opencode-session:")) continue;
    if (row.parentKind === "antigravity_subagent") continue; // no transcript of its own
    try {
      if (now - statSync(row.sourcePath).mtimeMs < withinMs) return true;
    } catch { /* vanished / unreadable — not fresh */ }
  }
  return false;
}

/**
 * Orphan every still-`running` subagent row for a task and settle it — the
 * counterpart to a run's own orphan path (boot reconciliation, a dead agent
 * session, …). Called when the thing those subagents were reporting into no
 * longer exists to hear from them, so their "running" status would otherwise
 * hold the task hostage forever. Safe to call with no watcher attached, no
 * rows to orphan, or mid-shutdown — this never touches the agent's process and never throws.
 */
export async function orphanRunningSubagents(taskId: string): Promise<void> {
  const watcher = watchers.get(taskId);
  let rows: Subagent[];
  try {
    rows = await subagentsDb.orphanRunning(taskId, Date.now());
  } catch (e) {
    console.error(`[claude-subagents] orphanRunning failed for task ${taskId}:`, e);
    for (const id of watcher?.runningIds() ?? []) handOverSettle(id, "orphaned", "inferred");
    return;
  }
  // A row the watcher still owes a write can be `running` in memory only, where
  // the UPDATE above could not see it: orphan it there too, or its next write
  // would bring it back as running.
  for (const id of watcher?.runningIds() ?? []) {
    if (watcher!.owesRow(id)) handOverSettle(id, "orphaned", "inferred");
  }
  if (rows.length === 0) return;
  for (const row of rows) {
    try {
      emitLifecycleForRow(row);
    } catch (e) {
      console.error(`[claude-subagents] orphan lifecycle emit failed for subagent ${row.id}:`, e);
    }
    // Mirror the DB flip into the watcher's in-memory state. Not every orphan
    // path detaches the watcher afterwards — `stopHeldTask` orphans a task
    // whose session stays alive — so without this the watcher would keep
    // believing those rows are `running`: a settled workflow container would
    // pin the poll on `FAST_POLL_MS` forever, and `checkDone`/`tailFile` would
    // keep re-deriving state for rows the DB has already retired.
    try {
      watcher?.syncSettled(row.id, "orphaned", row.endedAt ?? Date.now());
    } catch (e) {
      console.error(`[claude-subagents] orphan sync failed for subagent ${row.id}:`, e);
    }
  }
  await fireSettle(taskId);
}

/**
 * Run one synchronous watcher cycle for a task, right now, outside the poll
 * schedule — the deterministic fix for a hold-check race.
 *
 * The orchestrator decides whether a finished run must be HELD in `running`
 * by asking `subagents.hasRunning(taskId)` shortly (~`END_TURN_IDLE_FIRE_MS`)
 * after the turn's end_turn. But the signals that create those rows are
 * watcher-side and poll-driven: a task that has not yet discovered any
 * background agent polls at `SLOW_POLL_MS` (or `DEEP_IDLE_POLL_MS`), so a
 * workflow (or an async subagent) launched in the closing moments of a turn is
 * very likely NOT yet in the DB when that predicate runs. The card would then
 * flip to `review` and only be dragged back by `pullBackParkedTask` on the
 * next poll — a visible bounce plus a spurious status breadcrumb, on nearly
 * every workflow launch.
 *
 * Pumping here closes the window: the launch line is already in the main JSONL
 * by the time the turn ends, so one cycle registers the container/subagent rows
 * before the predicate reads them. A no-op when the task has no watcher (codex,
 * grok, tracking disabled) — never an error the caller has to handle.
 */
export async function pumpWatcherForHoldCheck(taskId: string): Promise<void> {
  if (!ENABLED) return;
  const handle = watchers.get(taskId);
  if (!handle) return;
  try {
    await handle.pump();
  } catch (e) {
    // `pump` → `cycle` already swallows its own failures; this is the
    // belt-and-braces guard so a future throw can never reach run settlement.
    console.error(`[claude-subagents] hold-check pump failed for task ${taskId}:`, e);
  }
}

/**
 * Live dispatch entry point for a background-task/agent completion
 * notification — the module export the orchestrator's
 * `setBackgroundTaskSettledHandler` wiring calls INSTEAD OF
 * `settleSubagentById` directly, so a Monitor id gets the terminal-vs-
 * activity receipt rule (see the module header's "Monitors" section)
 * instead of being unconditionally settled on its very first event. `body`
 * is the raw notification payload the session tailer extracted from the JSONL line
 * (`taskNotificationContent(evt)` — the line's own `content`/
 * `message.content` string, wrapper tags included; may carry SEVERAL
 * `<task-notification>` blocks on one batched `queue-operation` enqueue
 * line).
 *
 * Routing: if `taskId`'s watcher is attached and already tracks `id` as a
 * monitor, delegate to that watcher's own `applyMonitorNotification` — the
 * cheapest path, and the one that keeps `lastActivityAt`/ceiling state
 * current. Otherwise (no watcher for this task — tracking disabled, or a
 * spawn/first-notification race — or a watcher that simply doesn't know
 * this id yet), fall back to a DB lookup by id: a `monitor`-kind row still
 * gets the exact same terminal-vs-activity rule applied via
 * `applyMonitorNotificationForRow`; any OTHER kind of row (or an id this
 * module has never heard of at all) keeps today's EXACT behavior —
 * `settleSubagentById(id, "completed", "receipt")` unconditionally, since a
 * notification for a subagent/workflow/bg-shell row is always terminal.
 */
export async function handleBackgroundTaskNotification(
  taskId: string,
  id: string,
  body: string,
  lineTimestampMs: number | null = null,
): Promise<void> {
  const watcher = watchers.get(taskId);
  if (watcher?.hasMonitor(id)) {
    try {
      await watcher.applyMonitorNotification(id, body, lineTimestampMs);
    } catch (e) {
      console.error(`[claude-subagents] monitor notification apply failed for ${id}:`, e);
    }
    return;
  }
  // Finding #8 (code review, nice-to-have) — skip the `subagents.get(id)` DB
  // probe below when a watcher IS attached to this task and confidently
  // reports it tracks NO monitors at all: an id this task fired a
  // background-task notification for can only be a `monitor`-kind row if
  // some monitor exists for this task, so the DB lookup below could not
  // possibly find what `hasMonitor(id)` above didn't already rule out. Every
  // OTHER case still pays the probe, unchanged: no watcher attached at all
  // (the DB is the only source of truth for a watcher-less task); and a
  // watcher that DOES track at least one monitor, just not this particular
  // id — a monitor row can exist in the DB for a task whose current watcher
  // was armed before that row's insert (a fresh `attachSubagentWatcher` call
  // racing a not-yet-rehydrated row is the general shape of that gap), so
  // `hasAnyMonitor()` true does not imply `hasMonitor(id)` true and the probe
  // still earns its keep there.
  if (watcher && !watcher.hasAnyMonitor()) {
    await settleSubagentById(id, "completed", "receipt");
    return;
  }
  if (MONITORS_ENABLED) {
    let row: Subagent | null = null;
    try {
      row = await subagentsDb.get(id);
    } catch (e) {
      console.error(`[claude-subagents] DB lookup failed for background-task id ${id}:`, e);
    }
    if (row?.parentKind === "monitor") {
      try {
        await applyMonitorNotificationForRow(row, body, lineTimestampMs);
      } catch (e) {
        console.error(`[claude-subagents] monitor notification (DB fallback) failed for ${id}:`, e);
      }
      return;
    }
  }
  await settleSubagentById(id, "completed", "receipt");
}

/** What `attachSubagentWatcher` waits for, under the names it uses: it shadows
 *  each one with a copy whose calls wait outside its lag label. The database
 *  modules, then the helpers of this file that reach the database (or a file)
 *  through this module's own, unwrapped, imports. */
const dbModules = { runs, subagentsDb, tasks };
const waitingHelpers = {
  resolveRunId,
  fireSettle,
  fireParkedDiscovery,
  persistMonitorEvent,
  settleSubagentById,
  cascadeWorkflowAgents,
  readMeta,
  lstat,
};

/** `lstat`, or null when the path is not there (or cannot be read). */
function lstatOr(p: string): Stats | null {
  try { return lstatSync(p); } catch { return null; }
}

/** `m` with every method call wrapped in `wrap` (the watcher's `idle`). */
function callsOutsideLagLabel<M extends object>(m: M, wrap: <T>(p: Promise<T>) => Promise<T>): M {
  return new Proxy(m, {
    get(target, prop, receiver) {
      const v: unknown = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => wrap(Promise.resolve((v as (...a: unknown[]) => unknown).apply(target, args)));
    },
  });
}

/**
 * Start watching `<sessionId>/subagents/` for the given task. The directory is
 * derived from the main session's `jsonlPath` so it tracks whatever layout
 * (fresh vs legacy configDir) that path resolved to. Returns a handle whose
 * `detach()` releases all timers/watchers — and nothing else.
 */
export function attachSubagentWatcher(opts: {
  taskId: string;
  jsonlPath: string;
  /** Test-only: suppress the self-scheduling poll timer so a test drives the
   *  watcher via `pump()` instead of real timers. In this mode the seed runs
   *  synchronously inside attach and the first `pump()` drains the first
   *  cycle, preserving the pre-job-model ordering the unit tests rely on. */
  manual?: boolean;
  /** The run the attach belongs to — only used to attribute an event-loop
   *  stall during the cooperative seed / first pass to a run's status line
   *  (`beginLagLabel` context). Optional: falls back to the task's current
   *  `runId` at attach time. */
  runId?: string;
  /** Fired the moment a subagent's own transcript emits an API-error line
   *  (`isApiErrorMessage: true`), right after this module has already
   *  settled that subagent's row `failed`. This module has no visibility
   *  into the parent session tailer's `SessionState` (see the module header —
   *  read-only w.r.t. the agent), so it cannot itself abort the main turn;
   *  the session tailer wires this to `signalSubagentApiError` to do that part.
   *  `runId` (the subagent's OWN parent run — `FileState.runId`, captured at
   *  discovery time and stable thereafter) lets the session tailer side detect
   *  a stale async subagent from an OLDER run erroring while a NEWER run is
   *  in flight on the same session, and no-op instead of wrongly aborting
   *  the new run. */
  onApiError?: (info: { subagentId: string; detail: string; runId: string }) => void;
}): SubagentWatcherHandle {
  const { taskId } = opts;
  // Every database call this watcher waits for, its own or a helper's, waits
  // outside its lag label: the query runs on the database worker, so a stall
  // while it is pending is not this watcher's work. Without this, a stall that
  // landed during any of its pending database calls was blamed on the watcher.
  // A new helper that waits goes into `waitingHelpers`.
  const runs = callsOutsideLagLabel(dbModules.runs, idle);
  const subagentsDb = callsOutsideLagLabel(dbModules.subagentsDb, idle);
  const tasks = callsOutsideLagLabel(dbModules.tasks, idle);
  const {
    resolveRunId,
    fireSettle,
    fireParkedDiscovery,
    persistMonitorEvent,
    settleSubagentById,
    cascadeWorkflowAgents,
    readMeta,
    lstat,
  } = callsOutsideLagLabel(waitingHelpers, idle);
  // Make double-attach for the same task structurally impossible: whatever
  // was watching this task before (a stale reattach, a leftover from a prior
  // spawn) gets torn down before we build the new one.
  detachWatcherFor(taskId);

  if (!ENABLED) {
    return {
      ready: Promise.resolve(),
      settled: Promise.resolve(),
      detach() { /* disabled */ },
      pump() { return Promise.resolve(); },
      syncSettled() { /* disabled */ },
      hasMonitor() { return false; },
      applyMonitorNotification() { return Promise.resolve(false); },
      hasAnyMonitor() { return false; },
      trackedStatus() { return null; },
      runningIds() { return []; },
      owesRow() { return false; },
      oweRow() { /* disabled */ },
      rowWrites: () => 0,
    };
  }

  const sessionId = path.basename(opts.jsonlPath, ".jsonl");
  // Everything below the project dir is agent-writable. The folders listed or
  // watched in-process (`<session>/subagents`, its `workflows/` tree) must be
  // real directories all the way down from it, so a folder linked into a
  // protected location is never read under Agetor's identity (no-follow.ts).
  const projectDir = path.dirname(opts.jsonlPath);
  const subagentsDir = path.join(projectDir, sessionId, "subagents");
  const workflowsDir = path.join(subagentsDir, WORKFLOWS_SUBDIR);
  const files = new Map<string, FileState>();
  // Workflow CONTAINER rows this watcher knows about, keyed by container id
  // (= claude's workflow taskId). Populated by the main-JSONL launch scan and
  // by rehydration; NEVER merged into `files` (see `WorkflowState`).
  const workflows = new Map<string, WorkflowState>();
  // Workflow transcript dir -> byte cursor into its `journal.jsonl`. Keyed by
  // dir rather than by container id because an agent dir can become visible
  // before (or without) the launch line that names its container — the journal
  // receipts are useful either way.
  const wfJournals = new Map<string, number>();
  // Background shells (`Bash(run_in_background:true)`) this watcher knows
  // about, keyed by `backgroundTaskId` (= row PK). Like `workflows`, NEVER
  // merged into `files` — a bg shell's output file is raw text, not a JSONL
  // transcript, so none of `FileState`'s machinery applies (see
  // `BgShellState`, and the module header's "Background shells" section).
  const bgShells = new Map<string, BgShellState>();
  // Pending bg-shell launches, `toolUseId -> {description, timeoutMs}` —
  // bridges the assistant launch line to the immediate stub that follows it
  // (see `scanLineForBgShellLaunch`/`scanLineForBgShellStub`). Consumed
  // (deleted) by the stub half; also capped at `BG_SHELL_PENDING_MAX` so a
  // session whose stub is ever lost can't grow this unboundedly.
  const bgShellPending = new Map<string, { description: string | null; timeoutMs: number | null }>();
  // Monitors (the `Monitor` tool) this watcher knows about, keyed by the
  // launch stub's `taskId` (= row PK). Like `bgShells`, NEVER merged into
  // `files` — a monitor has no transcript of its own (see `MonitorState`,
  // and the module header's "Monitors" section).
  const monitors = new Map<string, MonitorState>();
  // Pending monitor launches, `toolUseId -> {description, timeoutMs,
  // persistent}` — bridges the assistant launch line to the immediate stub
  // that follows it (see `scanLineForMonitorLaunch`/`scanLineForMonitorStub`).
  // Mirrors `bgShellPending` exactly, including the `MONITOR_PENDING_MAX` cap.
  const monitorPending = new Map<string, { description: string | null; timeoutMs: number | null; persistent: boolean | null }>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  // What the last pass saw of the subagents folder (mtime) and of the main
  // transcript (size): `changedSinceLastPass` compares them between passes.
  let seenDirMtime = -1;
  let seenMainSize = -1;
  let detached = false;
  // Byte cursor into the MAIN session JSONL for `scanMainSignals` below —
  // independent of any per-subagent `FileState.offset`. Starts at 0 so a fresh
  // watcher (boot reattach, held-task repair) sees the full history on its
  // first scan, the same "offset 0 on attach" idiom the per-subagent
  // rehydration above relies on — but see the replay-window clamp after the
  // rehydration loop, which bounds that first read when the only reason to
  // scan is workflow signals.
  let mainOffset = 0;
  // Where the main scan has read a `tool_result` for each `tool_use_id`: the
  // start offset of the chunk that held the earliest such line. A subagent
  // discovered after its result was read rewinds the scan to that chunk
  // instead of to 0 (see `discover()`). One full rescan per new subagent
  // re-read a 30 MB transcript up to 81 times for one task (~2.4 GB), the
  // task with the most watcher stalls in core.log.
  const toolResultChunkAt = new Map<string, number>();
  // The lowest offset the main scan has read from; Infinity before its first
  // read. Above 0 when the replay window (`applyReplayWindowClamp`) skipped
  // older history, whose results `toolResultChunkAt` never saw.
  let mainScannedFrom = Number.POSITIVE_INFINITY;
  // Where the replay window cut the transcript, or -1. The first line read
  // there is likely a fragment: a result id on it is not put on record, so a
  // late key falls back to the full rewind instead of re-reading the fragment.
  let windowCutAt = -1;
  // The main-scan chunk a line failed in last, and how many passes in a row it
  // failed (`retryMainChunk`).
  let mainFailedChunk = -1;
  let mainFailures = 0;
  // `Date.now()` of the last discovery or change on disk — the idle clock for
  // the deep-idle tier (`DEEP_IDLE_POLL_MS`). Only consulted while
  // `files.size === 0` (see `tick`): once any subagent is ever discovered,
  // `files.size` never goes back to 0 for this watcher's lifetime, so the
  // deep-idle tier is permanently disqualified from then on — exactly the
  // "zero subagents ever discovered for the task" gate the plan calls for.
  let lastChangeAt = Date.now();

  // ── Cooperative jobs (seed + first cycle) ────────────────────────────────
  //
  // `attachSubagentWatcher` returns its handle SYNCHRONOUSLY but no longer does
  // the heavy start-up work inline. A task that has run for weeks can own
  // hundreds of subagent rows and hundreds of MB of transcripts; rehydrating
  // them (one DB query + stat per row) and replaying them from offset 0 on the
  // first cycle used to run as a single synchronous block inside the spawn /
  // reattach path and froze the whole Bun main thread (every HTTP route, SSE
  // stream, host call and pipeline runner) for seconds to minutes. The work is
  // now split into two `CoopJob`s — the SEED (this block: the rehydrate loop
  // plus the replay-window clamp) and the FIRST CYCLE (`createCycleJob(true)`,
  // defined next to `cycle`) — each a resumable state machine whose
  // `step(deadlineMs)` does work until `performance.now()` passes the deadline
  // and returns whether it finished.
  //
  //  • Production (`!opts.manual`): `runProduction()` steps a job in
  //    `JOB_SLICE_MS` slices with `await yieldToLoop()` between them, so no
  //    slice blocks the loop for more than ~one row / one read chunk
  //    (`TAIL_READ_CHUNK_BYTES` of one transcript or of the main JSONL — a
  //    large file is drained across several slices). Order: seed →
  //    resolve `handle.ready` → `FAST_POLL_MS` pause (the spawn path's "beat to
  //    settle", exactly as the first tick always had) → first cycle → resolve
  //    `handle.settled` → arm the steady-state `tick`. `cycle()` and
  //    `discover()` never run while either job is pending, and a
  //    production `pump()` is a no-op meanwhile (see the handle's doc).
  //  • `manual` (tests): the seed runs synchronously inside attach
  //    (`step(Infinity)`), exactly where the old inline loop ran, so anything a
  //    test observes right after attach is unchanged; the first `pump()` drains
  //    the first-cycle job with `step(Infinity)`, which executes the very same
  //    phases in the very same order as the old first `cycle()`.
  //
  // Every job body is the old code moved, not rewritten; only the loop
  // boundaries gained deadline checks (after each row / file / read chunk /
  // batch of lines, never before the first, so a slice always makes
  // progress). A `detach()`
  // mid-job makes the next `step` bail without touching anything.
  //
  // Rehydration never lets a bad row (or a DB hiccup) crash the caller: the
  // production job runs outside any tick's try/catch, so the seed job guards
  // itself rather than relying on `cycle()`'s wrapper (a throwing row aborts
  // the rest of the seed and is logged, as the old loop did).
  //
  // Reattach: rehydrate subagents this task already had so we resume their
  // tails from offset 0 (the DB-seeded `seen` set suppresses re-emission of
  // already-persisted lines). A row left `running` whose transcript is actually
  // finished gets reconciled by the normal done-check on the next tick.
  // Captured once, not per row: this is the staleness clock's start time
  // (W4) — every rehydrated row is "last heard from" as of THIS attach, not
  // the epoch (`lastAppendAt: 0` would otherwise make every reattached row
  // instantly eligible for `checkStale` on the very next pass).
  const attachedAt = Date.now();

  // ── Saving rows ──────────────────────────────────────────────────────────
  //
  // This watcher's memory decides what a row says, and the database follows. A
  // write that fails (the database worker restarting, say) therefore loses
  // nothing: the row is OWED, and every pass writes the owed rows from memory
  // before anything else, until each write lands. Nothing else repairs such a
  // row: the transcript line or the quiet period that decided it is not seen
  // twice, and a row left `running` holds its task for good. Both statements
  // are idempotent, so a write that landed and only lost its reply can be
  // repeated, and that repeat is what sends the frame and fires the hook.
  const owedRows = new Map<string, () => Subagent>();
  const rowWriteCount = new Map<string, number>();
  const bumpRowWrites = (id: string) => rowWriteCount.set(id, (rowWriteCount.get(id) ?? 0) + 1);

  /** How to read the row of a tracked `id` from memory, or null. */
  function rowInMemory(id: string): (() => Subagent) | null {
    const fs = files.get(id);
    if (fs) return () => toSubagentShape(fs, taskId);
    const w = workflows.get(id);
    if (w) return () => toWorkflowShape(w, taskId);
    const b = bgShells.get(id);
    if (b) return () => toBgShellShape(b, taskId);
    const m = monitors.get(id);
    if (m) return () => toMonitorShape(m, taskId);
    return null;
  }

  /** Write a row as memory has it, then tell the app: the tab strip's frame,
   *  then the hold (pulled back for a running row, checked for release after a
   *  settle). `kind` is `"new"` for a row this watcher just registered (a row
   *  that is born settled never held the card, so it fires no release check),
   *  `"status"` after a status change. Never throws: a failed write is owed. */
  async function saveRow(shape: () => Subagent, kind: "new" | "status"): Promise<void> {
    const written = shape();
    const { id } = written;
    const owed = owedRows.has(id);
    bumpRowWrites(id);
    try {
      // An owed row may be missing, out of date or both.
      // A detached watcher writes nothing more: the session's cleanup
      // (`orphanRunning`) has the last word on its rows.
      if (detached) return;
      if (kind === "new" || owed) await subagentsDb.insertIfAbsent(written);
      if (detached) return;
      if (kind === "status" || owed) await subagentsDb.setStatus(id, written.status, written.endedAt);
    } catch (e) {
      if (!owed) console.error(`[claude-subagents] saving subagent ${id} failed; every pass writes it again until it lands:`, e);
      owedRows.set(id, shape);
      return;
    } finally {
      bumpRowWrites(id);
    }
    const row = shape();
    const running = row.status === "running";
    // Settled (or resumed) while the write was in flight: the other flow's own
    // write may have run before this one, so write what memory says now.
    if (row.status !== written.status) owedRows.set(id, shape);
    // An owed settle of a container has not released its agents yet.
    else if (owed && row.parentKind === "workflow" && !running && !(await cascadeWorkflowAgents(taskId, row, 0))) return;
    else owedRows.delete(id);
    emitLifecycleForRow(row, running ? "started" : "finished");
    if (running) await fireParkedDiscovery(taskId);
    else if (kind === "status") await fireSettle(taskId);
  }

  /** Write every owed row again; the first thing each pass does. */
  async function saveOwedRows(): Promise<void> {
    for (const shape of [...owedRows.values()]) {
      if (detached) return;
      await saveRow(shape, "status");
    }
  }

  /** Rehydrate ONE persisted subagent row into the in-memory maps. The body of
   *  the old synchronous `for (const row of listForTask(taskId))` loop, moved
   *  verbatim — each `return` below is the old `continue`. */
  async function seedRow(row: Subagent): Promise<void> {
    // OpenCode child sessions: `sourcePath` is not a file, and
    // opencode-subagents.ts owns their status — never rehydrate them here.
    if (row.parentKind === "opencode_subagent" || row.sourcePath.startsWith("opencode-session:")) return;
    // A GitHub Copilot or Antigravity subagent row belongs to its own driver:
    // the orchestrator persists it from what that driver reports, and it has no
    // Claude transcript to tail. Seeding it as a JSONL subagent would, after a
    // switch to claude-code, re-read (and re-map with the Claude mapper)
    // whatever `sourcePath` named.
    if (row.parentKind === "copilot_subagent" || row.parentKind === "antigravity_subagent") return;
    if (row.parentKind === "workflow") {
      // Container rows are directory-backed: they must never enter `files`
      // (nothing to tail) and must never be resurrected here — a row the DB
      // says is `completed`/`orphaned` is rehydrated with THAT status, so
      // neither a replayed launch line nor the cadence check can flip it
      // back to running, and no "started" lifecycle is re-emitted for it.
      if (WORKFLOWS_ENABLED) {
        workflows.set(row.id, {
          id: row.id,
          dir: row.sourcePath,
          description: row.description,
          runId: row.runId ?? (await resolveRunId(taskId)) ?? row.id,
          status: row.status,
          startedAt: row.startedAt,
          endedAt: row.endedAt,
          toolUseId: row.toolUseId ?? null,
        });
        // Journal cursor starts at 0 like every other reattach cursor — the
        // receipts it replays all funnel through `settleSubagentById`, which
        // no-ops on already-settled rows.
        if (row.sourcePath && !wfJournals.has(row.sourcePath)) wfJournals.set(row.sourcePath, 0);
      }
      return;
    }
    if (row.parentKind === "bg_session") {
      // Route to `bgShells`, never `files` — a bg shell's output file is
      // raw text, not a JSONL transcript, so it must never be handed to
      // `tailFile`'s mapper-driven machinery (see `BgShellState`).
      if (BG_SHELLS_ENABLED) {
        // Offset starts at the file's CURRENT size (not 0, unlike every
        // `FileState` rehydration above): persisted `run_events` already
        // cover this row's history via the normal SSE-replay path, and a
        // raw-text tail has no per-line dedup key the way a JSONL tail
        // does — re-tailing from 0 would re-persist (and re-emit, since
        // `runs.appendEvent`'s dedup only applies to a provided
        // `line_uuid`, and a replayed batch would get a DIFFERENT
        // `bgshell:<id>:<offset>` key than its first pass) the entire
        // output as a duplicate stream. `0` on a stat failure (file
        // genuinely gone, or a transient FS error) degrades to "nothing
        // more to tail" rather than crashing rehydration.
        let offset = 0;
        if (row.sourcePath) {
          try { offset = (await lstat(row.sourcePath)).size; } catch { /* offset stays 0 */ }
        }
        bgShells.set(row.id, {
          id: row.id,
          runId: row.runId ?? (await resolveRunId(taskId)) ?? row.id,
          toolUseId: row.toolUseId ?? null,
          description: row.description,
          // Not persisted — a restart loses the specific Bash `timeout`;
          // `checkBgShellCeiling` falls back to `BG_SHELL_DEFAULT_TIMEOUT_MS`.
          timeoutMs: null,
          outputPath: row.sourcePath || null,
          offset,
          status: row.status,
          startedAt: row.startedAt,
          endedAt: row.endedAt,
          lastAppendAt: attachedAt,
          // Never rehydrated (not persisted), mirroring `receiptSettled`
          // below — a restart re-derives whichever matters the next time
          // this row's settle-relevant signal replays.
          settleFloor: null,
          receiptSettled: false,
        });
      }
      return;
    }
    if (row.parentKind === "monitor") {
      // Route to `monitors`, never `files` — a monitor has no transcript
      // of its own (see `MonitorState`, and the module header's
      // "Monitors" section).
      if (MONITORS_ENABLED) {
        // Finding #3(b) (code review) — superseded the old "any non-running
        // row is receiptSettled" seed, which made flip-back permanently
        // DEAD across a restart: `ceilingSettled` was always seeded
        // `false` here (never persisted), and `applyMonitorNotification`'s
        // flip-back gate is `m.ceilingSettled && !m.receiptSettled` — so a
        // row that was only EVER settled by the ceiling's guess (never an
        // authoritative receipt) rehydrated with its flip-back gate
        // structurally impossible to open.
        //
        // Now the gate is derived from what's actually on record in
        // `run_events`, which — unlike the in-memory `MonitorState` flags —
        // survives a restart: `persistMonitorEvent` (finding #3(a)) marks a
        // TERMINAL event's line_uuid with a `monitor:<id>:terminal:`
        // prefix that no ordinary (activity) event ever carries, so its
        // presence for this row IS the authoritative-receipt signal.
        //   - A receipt on record ⇒ `receiptSettled: true` (closed,
        //     mirrors the old behavior for a harness-terminated monitor).
        //   - No receipt on record AND the DB says `completed` ⇒ this row
        //     was settled only by `checkMonitorCeiling`'s GUESS ⇒
        //     `ceilingSettled: true` so a later live event can flip it back
        //     — restoring the guarantee the in-memory-only flags used to
        //     lose on every restart.
        //   - `running` (no receipt possible while running, by
        //     construction) ⇒ both `false`, unchanged from before.
        //   - Any OTHER terminal-ish status (e.g. `orphaned`, settled by a
        //     wholly different path than either receipt or ceiling) ⇒ both
        //     `false` — conservative: neither gate opens, so it can't be
        //     resurrected by a stray later event, matching this module's
        //     "don't presume resurrectable" default for a status this
        //     rule doesn't otherwise recognise.
        const receiptSettled = await runs.hasLineUuidPrefixForSubagent(taskId, row.id, `monitor:${row.id}:terminal:`);
        monitors.set(row.id, {
          id: row.id,
          runId: row.runId ?? (await resolveRunId(taskId)) ?? row.id,
          toolUseId: row.toolUseId ?? null,
          description: row.description,
          // Neither is persisted — a restart loses the specific
          // `timeout_ms`/`persistent` from the launch line;
          // `checkMonitorCeiling` falls back to the activity-anchored
          // `MONITOR_DEFAULT_STALE_MS`.
          timeoutMs: null,
          persistent: null,
          status: row.status,
          startedAt: row.startedAt,
          endedAt: row.endedAt,
          lastActivityAt: attachedAt,
          ceilingSettled: row.status === "completed" && !receiptSettled,
          receiptSettled,
        });
      }
      return;
    }
    // Pre-fix rows (and any row whose sidecar wasn't parsed for toolUseId
    // yet) have this NULL in the DB even though the sidecar itself carries
    // it — re-read it here so the tool_result scan below can find these
    // rows too. This is what repairs already-stuck prod rows on restart.
    let toolUseId = row.toolUseId ?? null;
    if (!toolUseId) {
      const meta = await readMeta(subagentsDir, row.id, subagentsDir);
      if (meta.toolUseId) {
        toolUseId = meta.toolUseId;
        await subagentsDb.setToolUseId(row.id, meta.toolUseId);
      }
    }
    // Replay floor (W1): the source file's size RIGHT NOW, before this
    // watcher ever reads a byte of it. Every attach re-tails from offset 0
    // (see `offset: 0` below), so without a floor the very first batch —
    // pure replay of history the row already settled from — would look
    // like "new bytes" to the flip-back block and resurrect a completed
    // row on every restart.
    //
    // Fix 7 — the floor's error fallback must distinguish "no file" from
    // "file exists but couldn't be stat'd": a file that's genuinely gone
    // (deleted transcript, race with cleanup) has no history to distrust,
    // so floor 0 (== "treat as freshly-discovered") is the safe default.
    // But a file that EXISTS and merely failed to `statSync` (permissions,
    // a transient FS error, an exotic mount) is the opposite case — there
    // IS history on disk, we just can't measure it right now — and 0 would
    // wrongly tell the flip-back block "everything in this file is new",
    // resurrecting a settled row (or worse, mis-treating its full replayed
    // content as a genuine resume) the moment it becomes readable again.
    // `Number.MAX_SAFE_INTEGER` makes every batch from this row read as
    // replay until a later `statSync` succeeds and the real size is used.
    let replayFloor = 0;
    // One async `lstat` (off the main thread, no-follow: the file is agent
    // writable) replaces the old `existsSync` + `statSync` pair: ENOENT is "no
    // file", any other failure is "exists but unmeasurable".
    try {
      replayFloor = (await lstat(row.sourcePath)).size;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") replayFloor = Number.MAX_SAFE_INTEGER;
    }
    const seen = await runs.seenLineUuidsForSubagent(taskId, row.id);
    files.set(row.id, {
      subagentId: row.id,
      parentKind: row.parentKind,
      runId: row.runId ?? (await resolveRunId(taskId)) ?? row.id,
      offset: 0,
      replayFloor,
      seen,
      sawEndOfTurn: false,
      lastAppendAt: attachedAt,
      status: row.status,
      sourcePath: row.sourcePath,
      agentType: row.agentType,
      description: row.description,
      spawnDepth: row.spawnDepth,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      toolUseId,
      // `"failed"` has exactly one writer in this codebase — the api-error
      // settle block below — so a rehydrated row already in that status
      // was necessarily api-errored pre-restart. Reconstructing the latch
      // here (not just at the live settle site) is what keeps the finding
      // #5 fix correct across a restart: an agetor restart right after an
      // api-error, followed by the same background agent resuming, must
      // still preserve `toolUseId` in the flip-back block below.
      apiErrored: row.status === "failed",
      // `staleSettled`/`receiptSettled` are never rehydrated (see their
      // doc on `FileState`) — a restart re-derives whichever of them
      // matters the next time this row's settle-relevant signal replays.
      staleSettled: false,
      receiptSettled: false,
      isAsync: false,
      lastPermissionMode: null,
    });
  }

  // Replay-window clamp. Before workflows, the main scan only ran at all when
  // some row was waiting on a `tool_result`, so the offset-0 full read was
  // paid rarely and deliberately. Workflow signals removed that gate — every
  // attach would otherwise read the WHOLE main transcript synchronously, and
  // these files reach tens of megabytes on a long-lived session while boot
  // reconciliation attaches several watchers back-to-back.
  //
  // So: when nothing needs the full history (no `running` row waiting on a
  // tool_result correlation), start the workflow scan `REPLAY_WINDOW_BYTES`
  // from the end instead of at 0. The tool_result path is untouched — it still
  // gets its full replay when it needs one, and `discover()` still rewinds to
  // 0 when a new correlation key shows up while that older history is unread.
  //
  // Accepted edges: (1) the first line read is very likely a partial one; it
  // fails `JSON.parse` and is skipped, which is exactly what a truncated line
  // deserves. (2) A workflow whose launch line sits further back than the
  // window is not re-registered by this scan — but if it was ever seen live
  // its row is already in the DB and rehydrated above (including its journal
  // cursor), and a workflow that was never seen at all belongs to a session
  // whose runs boot reconciliation orphans anyway. The window only needs to
  // cover "launched shortly before agetor went down", not all history.
  function applyReplayWindowClamp(): void {
    if (WORKFLOWS_ENABLED) {
      const needsFullReplay = [...files.values()].some((fs) => fs.status === "running" && fs.toolUseId);
      if (!needsFullReplay) {
        try {
          const size = statSync(opts.jsonlPath).size;
          if (size > REPLAY_WINDOW_BYTES) {
            mainOffset = size - REPLAY_WINDOW_BYTES;
            windowCutAt = mainOffset;
          }
        } catch { /* no main JSONL yet — offset 0 is already right */ }
      }
    }
  }

  /** The seed as a cooperative job over a `listForTask` snapshot taken on the
   *  first step. Idempotent: a row already present in any map is skipped, so a
   *  re-run (or a row something else rehydrated first) never double-registers.
   *  Runs the replay-window clamp when the last row is done (also after a
   *  logged failure, as the old inline sequence did). */
  function createSeedJob(): CoopJob {
    // Ids in the order of the first `listForTask` snapshot. The snapshot can be
    // several slices old, so each slice re-reads the task's rows ONCE (not one
    // primary-key read per row) and seeds each row as it is NOW: a row settled
    // (or deleted) while the seed yielded must not come back as running.
    let order: string[] | null = null;
    let idx = 0;
    let finished = false;
    let dbDown = false;
    return {
      async step(deadlineMs: number): Promise<boolean> {
        if (finished) return true;
        for (;;) {
          if (detached) { finished = true; return true; }
          try {
            const current = await subagentsDb.listForTask(taskId);
            if (order === null) order = current.map((r) => r.id);
            const byId = new Map(current.map((r) => [r.id, r] as const));
            while (idx < order.length) {
              if (detached) { finished = true; return true; }
              const id = order[idx]!;
              if (!files.has(id) && !workflows.has(id) && !bgShells.has(id) && !monitors.has(id)) {
                const row = byId.get(id);
                if (row && row.taskId === taskId) await seedRow(row);
              }
              idx++;
              if (idx < order.length && performance.now() >= deadlineMs) return false;
            }
          } catch (e) {
            // degrade gracefully — a bad rehydration row must not crash reattach —
            // but still log so a silently-empty subagent list is diagnosable.
            if (!dbDown) console.error(`[claude-subagents] rehydration failed for task ${taskId}:`, e);
            if (isDbWorkerError(e)) {
              // The database worker is restarting: a row skipped here would
              // never be tracked again, and a running one would hold its task.
              // Go on from the same row once it answers.
              dbDown = true;
              await idle(new Promise<void>((resolve) => setTimeout(resolve, FAST_POLL_MS)));
              continue;
            }
          }
          break;
        }
        finished = true;
        applyReplayWindowClamp();
        return true;
      },
    };
  }

  /** Call the per-attach `onApiError` hook, never letting a throwing hook
   *  reach `tailFile`/`cycle` — mirrors `fireSettle`/`fireParkedDiscovery`'s
   *  posture exactly: this hook runs orchestrator logic (the session tailer's
   *  `signalSubagentApiError`, which does DB-adjacent session-state work) we
   *  don't control, and a bad handler must not take the tail (or the poll
   *  timer driving it) down. */
  function fireApiError(info: { subagentId: string; detail: string; runId: string }): void {
    try {
      opts.onApiError?.(info);
    } catch (e) {
      console.error(`[claude-subagents] api-error hook threw for subagent ${info.subagentId}:`, e);
    }
  }

  /** Pick up newly-created `agent-*.jsonl` files. */
  async function discover(): Promise<void> {
    let entries: string[];
    if (!isPlainDirBelow(projectDir, subagentsDir)) return;
    try { entries = readdirSync(subagentsDir); } catch { return; }
    for (const name of entries) {
      const m = /^agent-(.+)\.jsonl$/.exec(name);
      if (!m) continue;
      const id = m[1]!;
      if (files.has(id)) continue;
      const runId = await resolveRunId(taskId);
      // Without a run to attach to we can't persist (run_events.run_id is NOT
      // NULL). In practice a live session always has a run; skip defensively
      // and retry on a later tick if that ever isn't true.
      if (!runId) continue;
      const meta = await readMeta(subagentsDir, id, subagentsDir);
      if (files.has(id) || detached) continue; // registered (or torn down) while we awaited
      const startedAt = Date.now();
      const fs: FileState = {
        subagentId: id,
        parentKind: "subagent",
        runId,
        offset: 0,
        // A freshly-discovered file is all-new by definition — nothing about
        // it has been read yet, let alone settled, so there is no history to
        // distrust. See `FileState.replayFloor` / the module header.
        replayFloor: 0,
        seen: new Set(),
        sawEndOfTurn: false,
        lastAppendAt: startedAt,
        status: "running",
        sourcePath: path.join(subagentsDir, name),
        agentType: meta.agentType,
        description: meta.description,
        spawnDepth: meta.spawnDepth,
        startedAt,
        endedAt: null,
        toolUseId: meta.toolUseId,
        apiErrored: false,
        staleSettled: false,
        receiptSettled: false,
        isAsync: false,
        lastPermissionMode: null,
      };
      files.set(id, fs);
      lastChangeAt = Date.now();
      // A new correlation key may have a tool_result the scan already read
      // past (its lines were consumed while only siblings were pending):
      // rewind so it is read again rather than strand the row until reboot.
      if (fs.toolUseId) rewindMainScanFor(fs.toolUseId);
      await saveRow(() => toSubagentShape(fs, taskId), "new");
    }
  }

  /** Rewind the main scan so a tool_result for `toolUseId` it already read past
   *  is read again: to the chunk where it was seen, or not at all when it was
   *  never seen (it is still ahead, and the next batch has the new key
   *  pending). Only when the scan skipped older history (the replay window)
   *  can an unseen result lie behind it; then the rewind is to 0, once, since
   *  that full read makes the record complete. */
  function rewindMainScanFor(toolUseId: string): void {
    const at = toolResultChunkAt.get(toolUseId);
    if (at !== undefined) {
      if (at < mainOffset) mainOffset = at;
    } else if (mainScannedFrom > 0) {
      mainOffset = 0;
    }
  }

  /** Record the `tool_use_id`s of the `tool_result` blocks on a main-JSONL
   *  line, for `rewindMainScanFor`. A substring test and a regex, never a
   *  parse: an id taken from a line that is not a real result only costs a
   *  rewind, which is what every new key used to cost. */
  function noteToolResults(line: string, chunkStart: number): void {
    if (!line.includes('"tool_result"')) return;
    for (const m of line.matchAll(TOOL_USE_ID_IN_LINE)) {
      const id = m[1]!;
      const prev = toolResultChunkAt.get(id);
      if (prev === undefined || chunkStart < prev) toolResultChunkAt.set(id, chunkStart);
    }
  }

  /** The workflow whose transcript dir is `dir`, if this watcher has seen its
   *  launch line (or rehydrated its row). Used only for labelling — agent
   *  discovery never waits on it.
   *
   *  Fix 10 — both sides are `path.resolve`d before comparison, mirroring
   *  `isInsideDir`'s posture: a container's `dir` comes from claude's own
   *  `transcriptDir` string while an agent's dir is built here with
   *  `path.join`, and those can disagree on a symlinked or non-normalised
   *  root (`/tmp` vs `/private/tmp` on macOS) even though they name the same
   *  directory — a naive `===` would then miss the match. */
  function workflowForDir(dir: string): WorkflowState | null {
    const resolved = path.resolve(dir);
    for (const w of workflows.values()) if (path.resolve(w.dir) === resolved) return w;
    return null;
  }

  /** The CONTAINER's current status for the workflow whose transcript dir is
   *  `dir` — preferring the in-memory `workflows` entry, falling back to the
   *  DB row when this watcher never saw (or has since forgotten) that
   *  container. The fallback matters because agent-file discovery and
   *  container-launch-line discovery are two independent scans of two
   *  different streams (a directory listing vs the main JSONL) — an agent
   *  file can become readdir-visible before this watcher's own main-JSONL
   *  scan has reached the launch line that would have populated `workflows`.
   *  `null` when neither source knows the container at all (still launching,
   *  or a layout this watcher has no visibility into). Used by the W7
   *  settle-on-discovery check in `discoverWorkflowAgents` and by `tailFile`'s
   *  flip-back guard (fix 1). Same path-normalization posture as
   *  `workflowForDir` (fix 10) — `path.resolve` both sides of the DB fallback
   *  comparison too. */
  async function containerStatusForDir(dir: string): Promise<SubagentStatus | null> {
    const w = workflowForDir(dir);
    if (w) return w.status;
    try {
      const resolved = path.resolve(dir);
      const row = (await subagentsDb.listForTask(taskId))
        .find((r) => r.parentKind === "workflow" && path.resolve(r.sourcePath) === resolved);
      return row?.status ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Should this file keep being tailed even though its row is no longer
   * `running`? Only for a workflow agent whose CONTAINER is still running.
   *
   * Steady-state tailing is restricted to `running` files. A workflow agent can be settled EARLY relative
   * to its transcript (its `journal.jsonl` receipt lands before the last lines
   * flush — which is the whole point of the receipt), and without this its tab
   * would be permanently truncated: the missing lines are never read again.
   *
   * Cheap: a settled agent's file has stopped growing, so this is a `statSync`
   * that reads nothing, and it stops entirely once the container settles.
   */
  function tailPastSettle(fs: FileState): boolean {
    if (fs.parentKind !== "workflow_agent") return false;
    for (const w of workflows.values()) {
      if (w.status === "running" && isInsideDir(fs.sourcePath, w.dir)) return true;
    }
    return false;
  }

  /**
   * Register (or re-learn) a workflow CONTAINER row from a launch line. This
   * is the row that carries the hold: `running` from launch until the
   * completion notification, so `subagents.hasRunning` stays true across the
   * quiet gaps between agent waves and the card never bounces
   * `running → review → running` mid-workflow.
   *
   * Idempotent in both directions: an id we already track in memory is left
   * alone, and an id whose row already exists in the DB is rehydrated with the
   * status the DB has — so replaying the main JSONL from offset 0 on every
   * reattach can never resurrect a settled workflow. `saveRow`'s insert is the
   * only write.
   */
  async function registerWorkflowContainer(
    id: string,
    dir: string,
    description: string | null,
    toolUseId: string | null,
  ): Promise<void> {
    if (workflows.has(id)) return;
    if (!wfJournals.has(dir)) wfJournals.set(dir, 0);

    const existing = await subagentsDb.get(id);
    // An id that already belongs to a row of a DIFFERENT kind is left entirely
    // alone: adopting it here would let the workflow completion notification
    // settle someone else's agent. (Harness ids collide only if claude's own
    // notification routing would already be broken — this is pure paranoia.)
    if (existing && existing.parentKind !== "workflow") return;
    if (existing) {
      workflows.set(id, {
        id,
        dir: existing.sourcePath || dir,
        description: existing.description,
        runId: existing.runId ?? (await resolveRunId(taskId)) ?? id,
        status: existing.status,
        startedAt: existing.startedAt,
        endedAt: existing.endedAt,
        toolUseId: existing.toolUseId ?? toolUseId,
      });
      lastChangeAt = Date.now();
      return;
    }

    const runId = await resolveRunId(taskId);
    // No run to attach to — same defensive skip `discover()` makes; a later
    // tick re-sees the same launch line only if the offset was rewound, so
    // rather than rely on that, leave the id untracked and let the next
    // reattach (offset 0) pick it up. In practice a live session always has a
    // run by the time a workflow launches.
    if (!runId) return;
    const startedAt = Date.now();
    const w: WorkflowState = {
      id,
      dir,
      description,
      runId,
      status: "running",
      startedAt,
      endedAt: null,
      // Recorded for provenance only. The container is deliberately NOT in the
      // `files` map, and `scanMainForToolResultLine` only ever considers
      // `files` entries — so the immediate `async_launched` tool_result that
      // carries this id can never false-settle the container the way it would
      // if containers were tracked like file-backed agents.
      toolUseId,
    };
    workflows.set(id, w);
    lastChangeAt = Date.now();
    // A workflow launched on a follow-up turn must pull a parked (`review`)
    // card back to `running`, exactly like a freshly-discovered subagent.
    await saveRow(() => toWorkflowShape(w, taskId), "new");
  }

  /** Pick up workflow transcript dirs and the `agent-*.jsonl` files inside
   *  them. Called from the same sites as `discover()`; tolerates the whole
   *  `workflows/` tree being absent (the common case — most tasks never launch
   *  a workflow). Each agent file becomes an ordinary tailed `FileState`, so
   *  its events land subagentId-tagged and it settles through the existing
   *  end_turn-idle path with no special casing downstream. */
  async function discoverWorkflowAgents(): Promise<void> {
    if (!WORKFLOWS_ENABLED) return;
    let dirs: string[];
    if (!isPlainDirBelow(projectDir, workflowsDir)) return;
    try { dirs = readdirSync(workflowsDir); } catch { return; }
    for (const dirName of dirs) {
      const dir = path.join(workflowsDir, dirName);
      let names: string[];
      // One `lstat` (the chain above it was just checked) — also skips a stray
      // file in `workflows/`.
      if (!isPlainDirBelow(workflowsDir, dir)) continue;
      try { names = readdirSync(dir); } catch { continue; }
      if (!wfJournals.has(dir)) {
        wfJournals.set(dir, 0);
        lastChangeAt = Date.now();
      }
      // Fix 10 — resolve the container's status ONCE per dir, before the
      // per-file loop, not once per discovered file. A workflow can spawn
      // many agents into the same dir in one pass; the container's status
      // cannot change mid-loop (nothing in this loop settles anything), so
      // recomputing it per file was pure waste.
      const containerStatus = await containerStatusForDir(dir);
      const bornSettled = containerStatus !== null && containerStatus !== "running";
      // Fix 11 — rewind this dir's journal cursor AT MOST ONCE per pass, only
      // if the pass actually discovered ≥1 new agent file here — not once per
      // file (see the W6 comment below for why a rewind is needed at all).
      let discoveredAny = false;
      for (const name of names) {
        const m = /^agent-(.+)\.jsonl$/.exec(name);
        if (!m) continue;
        const id = m[1]!;
        if (files.has(id)) continue;
        const runId = await resolveRunId(taskId);
        if (!runId) continue; // same defensive skip as `discover()`
        const meta = await readMeta(dir, id, workflowsDir);
        if (files.has(id) || detached) continue; // registered (or torn down) while we awaited
        const now = Date.now();
        const filePath = path.join(dir, name);
        // W7 — settle-on-discovery under an already-settled container.
        // `cascadeWorkflowAgents` only sweeps rows that exist in the DB at the
        // moment the container itself settles; an agent file that only
        // becomes readdir-visible AFTER that (a straggling flush, a slow
        // `readdir` race) is never touched by the cascade. Inserting such a
        // row `running` would resurrect a hold the container's settle already
        // released — so a container found settled at discovery time makes
        // this row `completed` from birth instead, never `running`.
        //
        // Fix 1 — a born-settled row's `replayFloor` must be the file's size
        // AT DISCOVERY, not 0. This row already has content on disk (it was
        // written before we ever looked at it) that fix 2 below will drain
        // exactly once; without a floor pinned here, that very drain would
        // look like "new bytes" to `tailFile`'s flip-back block on the SAME
        // cycle and immediately flip the row back to `running` — resurrecting
        // it before it ever renders as settled. Guarded: a file that vanished
        // between the `readdir` above and this `statSync` reads as floor 0
        // (equivalent to "freshly discovered"), not a crash of the pass.
        let replayFloor = 0;
        if (bornSettled) {
          try { replayFloor = statSync(filePath).size; } catch { /* floor stays 0 */ }
        }
        const fs: FileState = {
          subagentId: id,
          parentKind: "workflow_agent",
          runId,
          offset: 0,
          replayFloor,
          seen: new Set(),
          sawEndOfTurn: false,
          lastAppendAt: now,
          status: bornSettled ? "completed" : "running",
          sourcePath: filePath,
          agentType: meta.agentType,
          // A workflow agent's meta sidecar carries no `description`, so fall
          // back to the workflow's own name (or, before/without its launch
          // line, the transcript dir) — an unlabelled tab is worse than a
          // coarse one.
          description: meta.description ?? workflowForDir(dir)?.description ?? dirName,
          spawnDepth: meta.spawnDepth,
          startedAt: now,
          endedAt: bornSettled ? now : null,
          // No `toolUseId` in a workflow-agent sidecar: these agents are
          // spawned by the workflow harness, not by a parent `Agent` tool_use,
          // so there is no tool_result to correlate against. Leaving it null
          // also keeps them out of `scanMainSignals`'s pending set.
          toolUseId: null,
          apiErrored: false,
          staleSettled: false,
          receiptSettled: false,
          isAsync: false,
          lastPermissionMode: null,
        };
        files.set(id, fs);
        lastChangeAt = Date.now();
        discoveredAny = true;
        // Only a genuinely-running discovery pulls a parked task back — a row
        // born settled has no hold implications (W7's whole point).
        await saveRow(() => toSubagentShape(fs, taskId), "new");
      }
      // W6 — journal cursor rewind. A `result` receipt naming an agent
      // discovered in THIS pass may already have been consumed by
      // `tailJournals` before that row existed — the same readdir-visibility
      // race `discover()`'s rewind (`rewindMainScanFor`) covers for the main-JSONL
      // scan, mirrored here for the per-workflow journal cursor.
      // `settleSubagentById` is idempotent, so replaying an already-applied
      // receipt costs nothing — fix 11 only trims the rewind to once per
      // pass-with-a-discovery instead of once per file.
      if (discoveredAny) wfJournals.set(dir, 0);
    }
  }

  /**
   * Tail each known workflow dir's `journal.jsonl` — the harness's own
   * per-agent completion receipts (`{"type":"result","key","agentId","result"}`).
   * This is the flush-loss backstop: a workflow runs many agents concurrently
   * and an agent's own transcript can lose its terminal `end_turn` line under
   * that load, which would strand its row `running` forever (the same failure
   * class `scanLineForToolResult` exists to cover for synchronous subagents,
   * except a workflow agent has no tool_use id to correlate on).
   * `settleSubagentById` is idempotent, so a receipt for a row the idle path
   * already completed is a free no-op.
   */
  async function tailJournals(): Promise<void> {
    if (!WORKFLOWS_ENABLED) return;
    for (const [dir, offset] of wfJournals) {
      try {
        const { text, next } = readAppendedSync(path.join(dir, JOURNAL_FILE), offset);
        if (!text) continue;
        const lines = text.split("\n");
        const tail = lines.pop() ?? ""; // partial trailing line — re-read next tick
        wfJournals.set(dir, next - Buffer.byteLength(tail, "utf8"));
        for (const line of lines) {
          // Cheap prefilter: `started` receipts outnumber `result` ones and
          // carry nothing we act on.
          if (!line || !line.includes("result")) continue;
          try {
            const o = JSON.parse(line) as { type?: unknown; agentId?: unknown };
            if (o.type !== "result" || typeof o.agentId !== "string") continue;
            // Fix 4 — this is the harness's own authoritative completion
            // receipt, so it settles with `source: "receipt"`.
            await settleSubagentById(o.agentId, "completed", "receipt");
          } catch { /* one malformed receipt must not abort the rest */ }
        }
      } catch (e) {
        console.error(`[claude-subagents] journal tail failed for ${dir}:`, e);
      }
    }
  }

  /**
   * Live output tailing for `running` background shells — the counterpart to
   * `tailFile` for a raw stdout/stderr redirect instead of a JSONL transcript
   * (see the module header's "Background shells" section). No mapper, no
   * line-level parsing, no per-line dedup: `readAppendedSync` hands back
   * whatever new bytes exist and they're persisted/emitted verbatim as ONE
   * `stdout` event per batch — mirrors `tailFile`'s persist/emit idiom
   * exactly (`runs.appendEvent` + the matching `emitFn` call, both taskId-
   * tagged; the frame carries the stored row's `id`/`ts` and is sent only
   * when the row was actually inserted).
   *
   * `line_uuid = "bgshell:<id>:<batchStartOffset>"` — the batch's starting
   * offset is a stable, monotonically-increasing key per shell, so a
   * duplicate emit of the same batch (should this ever run twice for the
   * same bytes) is deduped by the `(run_id, line_uuid)` partial unique index
   * exactly like every other persisted stream.
   *
   * Skips a shell with no known `outputPath` (the best-effort parse in
   * `scanLineForBgShellStub` missed) — its row still holds the task, it just
   * has no live tab content. `readAppendedSync` itself never throws (ENOENT/
   * stat errors degrade to "nothing appended"), so this needs no try/catch of
   * its own.
   *
   * Review fix R4 — each read is capped at `BG_SHELL_BATCH_MAX_BYTES`; a
   * shell that outpaces the cap simply drains over more ticks (`b.offset`
   * only advances by what was actually read, so nothing is skipped, only
   * deferred). A batch that lands mid multi-byte UTF-8 sequence renders that
   * one boundary byte-run as the `�` replacement character in this
   * batch's text — a cosmetic, self-healing artifact (the next batch's bytes
   * are unaffected), accepted the same way this file already accepts
   * `tailFile`'s "a batch straddling the replay floor is conservatively
   * treated as replay for one extra tick" trade-off.
   */
  async function tailBgShells(): Promise<void> {
    for (const b of bgShells.values()) {
      if (b.status !== "running" || !b.outputPath) continue;
      const batchStart = b.offset;
      const { text, next } = readAppendedSync(b.outputPath, b.offset, BG_SHELL_BATCH_MAX_BYTES);
      if (!text) continue;
      b.offset = next;
      b.lastAppendAt = Date.now();
      const runId = b.runId;
      const bgId = b.id;
      try {
        await idle(appendAndEmit(
          runId,
          () => runs.appendEvent(runId, "stdout", text, `bgshell:${bgId}:${batchStart}`, bgId),
          (row) => underLagLabel(() => {
            if (row) emitFn?.({ id: row.id, runId, taskId, stream: "stdout", data: text, ts: row.ts, subagentId: bgId });
          }),
        ));
      } catch (e) {
        console.error(`[claude-subagents] failed to persist bg-shell output for ${bgId}:`, e);
      }
    }
  }

  /** Tail one subagent file: dispatch newly-appended lines through the shared
   *  mapper, persisting + emitting each chunk tagged with the subagent id.
   *
   *  The delta is read in `readChunkBytes` chunks (see `TAIL_READ_CHUNK_BYTES`)
   *  and each chunk's complete lines are dispatched before the next is read.
   *  With the default `deadlineMs` (`Infinity`) every chunk is drained in this
   *  one call — the steady-state cycle and manual `pump()`
   *  see exactly the outcome of the old single read. The cooperative first
   *  cycle passes its slice deadline: once a chunk is done and the deadline
   *  has passed, this returns `false` with `fs.offset` resting on a line
   *  boundary, and the job resumes the same file in its next slice (passing
   *  the SAME `batchStart`). Returns `true` once nothing complete is left.
   *
   *  `batchStart` is the replay-floor check's input (W1), captured BEFORE the
   *  first read advances `fs.offset`. A batch that STARTS below
   *  `fs.replayFloor` is, in full or in part, replayed history (every attach
   *  re-tails from offset 0), so the flip-back block must not treat it as
   *  evidence of a genuine resume. A batch that straddles the floor (starts
   *  below, ends at/beyond it) is conservatively treated as replay for THIS
   *  batch — the very next batch (if the agent is actually still writing)
   *  starts at/beyond the floor and flips then, at most one poll interval
   *  later. That's a deliberate trade: a false "still replay" for one extra
   *  tick is cheap: a false "genuine resume" would resurrect a settled row
   *  and retire its `toolUseId`, so no floor check is what we're guarding
   *  against. A "batch" is the whole drain, not one chunk: every chunk of it
   *  is judged against the drain's starting offset, so chunking (and a
   *  drain spread over several slices) never changes which bytes count as
   *  replay. */
  /** Rows whose stored path the transcript worker refused (outside the dirs
   *  this watcher may read): logged once each, then settled `orphaned` so a row
   *  that can never be tailed stops holding its task. `allowedRoot` stays as is. */
  async function noteRefusedTranscriptPath(fs: FileState): Promise<void> {
    // The "logged once" mark lives on the row's own FileState, so it is dropped
    // with the row instead of accumulating in a separate set.
    if (fs.refusalLogged) return;
    fs.refusalLogged = true;
    console.warn(
      `[claude-subagents] transcript path refused for subagent ${fs.subagentId} of task ${taskId}: not under this session's ${fs.parentKind === "workflow_agent" ? "workflows" : "subagents"} directory; settling it as orphaned`,
    );
    if (fs.status === "running") await settleSubagentById(fs.subagentId, "orphaned");
  }

  async function tailFile(fs: FileState, deadlineMs = Infinity, batchStart = fs.offset): Promise<boolean> {
    // The directory the transcript worker validates the path against: the
    // subagents dir, or the workflows tree for a workflow agent.
    const root = fs.parentKind === "workflow_agent" ? workflowsDir : subagentsDir;
    for (;;) {
      let chunk;
      try {
        chunk = await idle(getTranscriptClient().readChunk(fs.sourcePath, fs.offset, readChunkBytes, root));
      } catch (e) {
        // The worker refused the path (not a plain location under `root`: the
        // old read treated that as "nothing here") or failed. Either way the
        // cursor stays put and a later pass retries.
        if (e instanceof TranscriptClientError && e.code === "EINVAL") {
          await noteRefusedTranscriptPath(fs);
        } else {
          console.error(`[claude-subagents] transcript read failed for ${fs.subagentId}:`, e);
        }
        return true;
      }
      if (detached) return true; // torn down while the read was in flight: touch nothing
      if (chunk.nextOffset === fs.offset) return true; // nothing complete appended
      fs.offset = chunk.nextOffset;
      await dispatchTailedLines(fs, chunk.lines, batchStart);
      if (chunk.eof) return true;
      if (performance.now() >= deadlineMs) return false;
    }
  }

  /** The per-chunk half of `tailFile`: dispatch one chunk's complete lines. */
  async function dispatchTailedLines(fs: FileState, lines: ParsedLine[], batchStart: number): Promise<void> {
    // Fix 1 (general guard) — a workflow agent whose CONTAINER is settled must
    // never flip back to `running`, independent of `replayFloor`. The floor
    // covers the discovery-time case (a row born under an already-settled
    // container, fix 1's other half in `discoverWorkflowAgents`); this covers
    // every OTHER tick — e.g. the container settles WHILE this row's own file
    // is still trickling a trailing flush, or settles between two batches of
    // an otherwise-legitimate-looking resume. Computed once per chunk (not per
    // line): `fs.parentKind`/`fs.sourcePath` never change across this chunk,
    // and the container's status cannot change mid-chunk either (nothing in
    // this function settles a container). Re-reading it per chunk rather than
    // per drain only makes it more current when a drain spans several
    // cooperative slices. Cheap — a plain map lookup, falling back to one DB
    // scan only when this watcher never saw the launch line.
    let containerSettled = false;
    if (fs.parentKind === "workflow_agent") {
      const status = await containerStatusForDir(path.dirname(fs.sourcePath));
      containerSettled = status !== null && status !== "running";
    }
    // The chunk's events, inserted with ONE `appendEvents` call per flush (one
    // transaction, ids in order) instead of an autocommit insert per event.
    // Flushed before any status write that, in the old per-event order, came
    // AFTER the earlier lines' events and BEFORE this line's (the flip-back
    // and the api-error settle), and once more when the chunk ends.
    let chunks: PendingChunk[] = [];
    const flushChunks = async (): Promise<void> => {
      if (chunks.length === 0) return;
      const batch = chunks;
      chunks = [];
      // The inserts are waited for outside the lag label; the live sends right
      // after each one are attach work and run under it.
      await idle(persistSubagentChunks(fs.runId, taskId, fs.subagentId, batch, underLagLabel));
    };
    try {
    for (const pl of lines) {
      if (pl.error === TOO_LARGE_ERROR) {
        // A single line over the worker's per-line cap: skipped (the cursor is
        // already past it), counted once here rather than read into memory.
        tooLargeSkipped++;
        console.error(`[claude-subagents] skipped an over-long line in ${fs.sourcePath} (${tooLargeSkipped} so far for task ${taskId})`);
        continue;
      }
      if (!pl.raw) continue;
      // Line-level dedup (the mapper can fire onChunk several times per line —
      // one per content block — all sharing the line uuid, so we must gate on
      // the line, not per onChunk call). Peek the uuid + end_turn first.
      let uuid: string | undefined;
      let endTurnHint = false;
      // Detected here (parsed-flag peek), NOT by string-matching the
      // rendered `CLAUDE_API_ERROR_STATUS_PREFIX` status chunk after the
      // mapper runs: the mapper's `isMeta` path forwards transcript text
      // verbatim on the `status` stream, so a transcript-controlled string
      // could otherwise spoof the sentinel, and a future wording change to
      // `formatApiErrorDetail` would silently break detection. Reading
      // `isApiErrorMessage`/`apiErrorStatus` straight off the JSONL line
      // sidesteps both.
      let apiErrorInfo: { detail: string } | null = null;
      // Peeked but not yet applied to `fs.lastPermissionMode` — see below for
      // why the apply is deferred past the dedup-skip continue.
      let linePermissionMode: string | undefined;
      // Fix 4 — this line's `type`, peeked for the receipt-settled flip-back
      // guard below: only a genuine new `user` line (a fresh prompt to a
      // resumed agent) may resurrect a `receiptSettled` row.
      let lineType: string | undefined;
      try {
        // The worker already parsed the line; a parse failure arrives as
        // `pl.error` and falls through to the mapper's stderr chunk below.
        if (pl.error !== undefined) throw new Error(pl.error);
        const o = pl.parsed as {
          uuid?: unknown;
          type?: unknown;
          message?: { stop_reason?: unknown };
          isApiErrorMessage?: unknown;
          apiErrorStatus?: unknown;
          permissionMode?: unknown;
        };
        uuid = typeof o.uuid === "string" ? o.uuid : undefined;
        lineType = typeof o.type === "string" ? o.type : undefined;
        endTurnHint = o.type === "assistant" && o.message?.stop_reason === "end_turn";
        // Gate the WHOLE api-error settle on `uuid` being a string: a
        // uuid-less line has no durable dedup key (`fs.seen` and
        // `run_events.line_uuid` both key off it), so a replayed uuid-less
        // line on a boot reattach would look brand-new every time and could
        // re-fire the settle (and `onApiError` → an abort of whatever run
        // happens to be in flight at that point) on every restart. Real
        // claude JSONL lines always carry a uuid in practice, so this only
        // ever excludes a malformed/synthetic line — never a genuine error.
        if (uuid !== undefined && o.isApiErrorMessage === true) {
          apiErrorInfo = {
            detail: formatApiErrorDetail(typeof o.apiErrorStatus === "number" ? o.apiErrorStatus : undefined),
          };
        }
        // Also mirror `user` lines' `permissionMode`, not just the dedicated
        // `system`/`permission-mode` marker lines: `mapParsedEventToChunks`'s
        // `case "user"` (claude-transcript.ts) emits the SAME `permission-mode: X`
        // status chunk off a `user` line's `permissionMode` as a fallback
        // signal, gated on `lastPermissionMode`. A subagent JSONL with no
        // marker lines at all (the common case) would otherwise never advance
        // `fs.lastPermissionMode`, so every `user`/`tool_result` line's
        // `permissionMode` compares against a stale (often `null`) value and
        // re-emits an unchanged-mode chip on every single line. Mirroring
        // `user` lines here keeps this dedup in lockstep with the mapper's.
        if ((o.type === "system" || o.type === "permission-mode" || o.type === "user")
          && typeof o.permissionMode === "string") {
          linePermissionMode = o.permissionMode;
        }
      } catch { /* fall through; mapper will surface the parse error */ }

      // Mirror the mode into `fs.lastPermissionMode` BEFORE the dedup-skip
      // continue below. Defensive ordering rather than a currently-exercised
      // path: real permission-mode JSONL lines carry no uuid, so they never
      // hit the `fs.seen` continue in the first place — they re-emit once
      // per reattach (the offset-0 replay has no dedup key for them), and
      // the UI's render-time collapse (`collapseRepeatedModeStatus`) is what
      // masks that residual repeat today. Keeping the mirror above the
      // continue means that if claude ever ships a uuid-bearing variant of
      // this line, it still rehydrates `fs.lastPermissionMode` correctly on
      // replay without re-emitting a chip, with no code change needed here.
      // `prevPermissionMode` is captured first so the mapper call below (for
      // lines that ARE new) compares against what we knew before this line,
      // not this line's own value.
      const prevPermissionMode = fs.lastPermissionMode;
      if (linePermissionMode !== undefined) fs.lastPermissionMode = linePermissionMode;

      if (uuid && fs.seen.has(uuid)) {
        if (endTurnHint) fs.sawEndOfTurn = true;
        continue;
      }
      // A previously-finished subagent that started writing again (resumed
      // background agent) flips back to running before we emit its new turn.
      // Reset the end-of-turn latch so the new turn must produce its OWN
      // end_turn before `checkDone` can complete it again — otherwise the stale
      // `sawEndOfTurn` from the prior turn would mark it done mid-resume.
      //
      // Gated on `batchStart >= fs.replayFloor` (W1): a batch that STARTS
      // below the floor is replayed history — every attach re-tails this
      // file from offset 0 — not evidence the agent is genuinely alive again.
      // Without this gate, EVERY attach flips EVERY settled row back to
      // running on its very first batch, because a transcript's
      // mapper-silent lines (types the mapper doesn't persist, e.g.
      // `attachment`) are never recorded in `fs.seen`/`run_events.line_uuid`
      // and so always look "unseen" on replay — measured 10-17 such lines per
      // real transcript, present in both stuck AND normally-completed
      // sessions alike. This was the actual mechanism behind rows getting
      // stuck `running` forever (root-caused in the plan doc as D2). A batch
      // below the floor still falls through to the mapper call below
      // unchanged — it still persists/emits its chunks and still latches
      // `sawEndOfTurn` — only the status flip / `toolUseId` retirement /
      // `started` re-emit are skipped. A batch that straddles the floor
      // (starts below it, ends beyond it) is conservatively treated as replay
      // for THIS batch; if the agent really is still writing, its very next
      // batch starts at/beyond the floor and flips then — at most one poll
      // interval later, versus a settled row resurrected forever.
      //
      // Fix 4 — a `receiptSettled` row narrows this further: an authoritative
      // receipt (a `<task-notification>` or journal `result` line) already
      // said the agent is over, so only a genuinely NEW `user` line (a fresh
      // prompt to a resumed agent) may resurrect it. A trailing
      // `assistant`/`attachment` flush landing just after the receipt — the
      // live race this fix closes — must not resurrect the row: claude never
      // continues a finished agent without a new user turn, so the harness
      // receipt outranks a stray beyond-floor line that isn't one.
      const blockedByReceiptSettle = fs.receiptSettled && lineType !== "user";
      if (
        fs.status !== "running" &&
        batchStart >= fs.replayFloor &&
        !containerSettled &&
        !blockedByReceiptSettle
      ) {
        fs.status = "running";
        fs.endedAt = null;
        fs.sawEndOfTurn = false;
        // Retire the tool_result correlation key: the parent's receipt for
        // the ORIGINAL Agent tool_use predates this resume, so from here on
        // it can only mis-settle the agent. Thanks to the replay-floor gate
        // above, this branch by construction only ever runs for a batch
        // AT/BEYOND the floor — bytes this watcher has never read before, a
        // genuine resume — so (unlike before W1) there is no "transient
        // post-restart re-settle via replay" case left to worry about here;
        // the floor already ruled that out before this line runs.
        //
        // EXCEPT when the row being flipped was settled `failed` via an
        // API error (`fs.apiErrored`) OR `completed` via the staleness
        // backstop (`fs.staleSettled`, fix 13): for a SYNCHRONOUS subagent,
        // `toolUseId` is the ONLY remaining fallback settle signal
        // (`scanLineForToolResult`) — the agent's own transcript may never
        // produce another terminal end_turn (that is the exact hang class
        // this feature exists to fix) and there is no task-notification for
        // a synchronous agent either. Retiring the id here would stop that
        // fallback from ever firing again, stranding the row `running`
        // forever after this trailing append — reintroducing the bug.
        // Keeping it means trailing garbage appended after the abort can
        // still be reconciled via the tool_result scan. The asymmetry with
        // the `completed`-via-`checkDone`-row case above is deliberate: an
        // ordinarily-completed row's stale tool_result genuinely predates the
        // resume and retiring it there only prevents a MIS-settle, never a
        // stuck one — so that case still retires unconditionally.
        if (!fs.apiErrored && !fs.staleSettled) fs.toolUseId = null;
        fs.apiErrored = false;
        fs.staleSettled = false;
        fs.receiptSettled = false;
        await flushChunks();
        await saveRow(() => toSubagentShape(fs, taskId), "status");
      }
      const { endOfTurn } = mapTailedLine(
        pl,
        (stream, data, lineUuid) => {
          chunks.push({ stream, data, lineUuid: lineUuid ?? null });
        },
        // Ask the mapper to carry this line's uuid on its own api-error
        // `status` chunk too (unlike the MAIN stream's `dispatchLine`,
        // which never opts in — see `mapParsedEventToChunks`'s doc): gives
        // the row a durable `line_uuid` even in the edge case where the
        // line has no text content block to carry it instead, so reattach
        // seeding (`seenLineUuidsForSubagent`, below) reliably covers this
        // line. A harmless no-op write when a text block IS present (the
        // common case) — INSERT OR IGNORE just keeps that first row.
        true,
        prevPermissionMode,
      );
      if (uuid) fs.seen.add(uuid);
      if (endOfTurn) fs.sawEndOfTurn = true;
      fs.lastAppendAt = Date.now();
      // A reattach replay never reaches here for a HISTORICAL error line:
      // `fs.seen` is seeded from `run_events.line_uuid` on rehydrate, so the
      // dedup check above (`if (uuid && fs.seen.has(uuid))`) skips the line
      // — and this whole per-line block — before we ever get here again.
      //
      // Fix 12 — additionally gated on `batchStart >= fs.replayFloor`, the
      // same floor `tailFile`'s flip-back block uses: a genuine NEW api-error
      // always arrives in a batch beyond the floor, so this can never exclude
      // a real live error. It closes the symmetric edge the dedup comment
      // above doesn't cover — a mapper-silent/uuid-less error-shaped line (no
      // durable dedup key) replayed below the floor on a born-settled or
      // rehydrated row must not be mistaken for a fresh failure.
      if (apiErrorInfo !== null && batchStart >= fs.replayFloor) {
        // Settle immediately — do NOT wait for `DONE_IDLE_MS`. Mirrors
        // `checkDone`'s completed block, but `failed` instead of `completed`.
        fs.status = "failed";
        fs.endedAt = fs.lastAppendAt;
        fs.apiErrored = true;
        await flushChunks();
        await saveRow(() => toSubagentShape(fs, taskId), "status");
        fireApiError({ subagentId: fs.subagentId, detail: apiErrorInfo.detail, runId: fs.runId });
      }
    }
    } finally {
      await flushChunks();
    }
  }

  /** Flip subagents to `completed` once their transcript ends + goes quiet. */
  async function checkDone(now: number): Promise<void> {
    for (const fs of files.values()) {
      if (fs.status === "running" && fs.sawEndOfTurn && now - fs.lastAppendAt > DONE_IDLE_MS) {
        fs.status = "completed";
        fs.endedAt = now;
        // `saveRow` fires the settle hook only once its write landed: the
        // orchestrator's release predicate reads `subagentsDb.hasRunning`.
        await saveRow(() => toSubagentShape(fs, taskId), "status");
      }
    }
  }

  /**
   * W4 — terminal staleness backstop. Flips a `running` row `completed` when
   * it has NEVER seen its transcript's terminal end_turn line (the
   * `checkDone` path never applies to it) AND has produced no new bytes for
   * `STALE_SUBAGENT_SETTLE_MS`. This is the settle-of-last-resort for a row
   * whose transcript lost its end_turn to the known claude flush-loss class
   * AND whose one-shot receipt (an async task-notification, or a synchronous
   * tool_result) is gone from disk or was never written at all — with no
   * bytes left to arrive and no receipt left to consume, nothing else in this
   * module can ever close the row otherwise, and it would hold its task's
   * card in `running` forever.
   *
   * Deliberately restricted to FILE-BACKED rows (`files`, not `workflows`):
   * a workflow CONTAINER is directory-backed — it has no transcript of its
   * own to go quiet, and its lifetime legitimately spans long idle gaps
   * BETWEEN agent waves — so it is settled only by its completion
   * notification or the generic orphan paths, never by staleness.
   *
   * Same DB-write-before-`fireSettle` ordering as `checkDone` (`saveRow`), for
   * the same reason: the orchestrator's release predicate reads
   * `subagentsDb.hasRunning` and must see the write.
   *
   * If the agent WAS actually still alive and later appends again, W1's
   * beyond-floor flip-back in `tailFile` returns the row to `running` — a
   * brief card bounce (running → review → running) rather than the
   * pre-fix failure mode of a card stuck `running` forever. A conservative
   * default (10 minutes) keeps that bounce rare; `AGETOR_SUBAGENT_STALE_MS`
   * exists for the operator/test who needs a different threshold.
   */
  async function checkStale(now: number): Promise<void> {
    if (sdkOwned(taskId)) return; // the host's task list decides, never a quiet period (plan §7.8)
    for (const fs of files.values()) {
      if (
        fs.status === "running" &&
        !fs.sawEndOfTurn &&
        now - fs.lastAppendAt > STALE_SUBAGENT_SETTLE_MS
      ) {
        fs.status = "completed";
        fs.endedAt = now;
        // Fix 13 — latch, mirroring `apiErrored`: lets `tailFile`'s flip-back
        // keep this row's `toolUseId` alive on a later resume, since a
        // stale-settled synchronous subagent has no other fallback settle
        // signal left (see `FileState.staleSettled`'s doc).
        fs.staleSettled = true;
        await saveRow(() => toSubagentShape(fs, taskId), "status");
      }
    }
  }

  /**
   * Bounded ceiling for a tracked background shell (see the module header's
   * "Background shells" section) — the "the hold is bounded" half of the
   * feature. A `running` bg shell has no transcript to go idle by
   * construction (it is never entered into `files`, so `checkStale` never
   * sees it), so without this a lost completion notification would hold its
   * task in `running` forever.
   *
   * Forward direction: once `now - lastAppendAt` exceeds the shell's own Bash
   * `timeout` (or `BG_SHELL_DEFAULT_TIMEOUT_MS` when absent/rehydrated) plus
   * `BG_SHELL_TIMEOUT_MARGIN_MS`, settle `completed` (inferred, NOT receipt —
   * see `BgShellState.receiptSettled`) and record `settleFloor` (the output
   * offset at settle time) for the flip-back half below.
   *
   * Review fix R1 — anchored on `lastAppendAt` (last sign of life), NOT the
   * immutable `startedAt`. An `startedAt` anchor never moves, so once total
   * runtime crossed the ceiling it would stay crossed forever: the row
   * settles here, flips back next tick on `tailBgShells`'s [now-in-the-past]
   * output growth (since the row was never actually idle), and immediately
   * re-crosses the same `startedAt`-based ceiling on the tick after that —
   * oscillating settle↔flip-back roughly once per poll interval for as long
   * as the shell keeps writing (≈50 column flips + ~100 DB writes/min in the
   * finding this fixes). `lastAppendAt` only stops advancing once the shell
   * actually goes quiet, so an actively-writing shell is alive BY EVIDENCE
   * and never trips the ceiling; a genuinely silent one settles exactly
   * `ceiling` after its last observed byte, same as before this fix for that
   * case. See `BgShellState.lastAppendAt`'s own doc for the seed/advance/
   * reset points that make this anchor trustworthy.
   *
   * Flip-back direction: mirrors `checkStale`'s "bounce rather than strand"
   * trade-off (W4, see the module header) — a ceiling settle is only a
   * GUESS, so evidence it was wrong (the output file growing past
   * `settleFloor`, meaning the shell was actually still alive) resumes the
   * hold (and, per R1, resets `lastAppendAt` so the resumed row gets a fresh
   * ceiling window rather than being instantly re-eligible). Skipped
   * entirely for a `receiptSettled` row: the harness already said that one
   * is over, and a trailing flush to its output file after the fact must not
   * resurrect it — same posture as `tailFile`'s `blockedByReceiptSettle`
   * guard for file-backed rows. Review fix R3 — also bounded in TIME, not
   * just by the `receiptSettled` latch: a row that hasn't proven itself
   * alive within one more `BG_SHELL_TIMEOUT_MARGIN_MS` past its inferred
   * settle never will, so it permanently drops out of this per-tick
   * `statSync` watch instead of paying it forever.
   */
  async function checkBgShellCeiling(now: number): Promise<void> {
    if (sdkOwned(taskId)) return; // the host's task list decides, never a ceiling (plan §7.8)
    for (const b of bgShells.values()) {
      if (b.status === "running") {
        const ceiling = (b.timeoutMs ?? BG_SHELL_DEFAULT_TIMEOUT_MS) + BG_SHELL_TIMEOUT_MARGIN_MS;
        if (now - b.lastAppendAt > ceiling) {
          b.status = "completed";
          b.endedAt = now;
          b.settleFloor = b.offset;
          await saveRow(() => toBgShellShape(b, taskId), "status");
        }
        continue;
      }
      // Flip-back candidates only: a row with no `settleFloor` was either
      // never ceiling-settled or was settled some other way (receipt,
      // orphan) that never set one — nothing to compare against either way.
      if (b.receiptSettled || b.settleFloor === null || !b.outputPath) continue;
      // Review fix R3 — permanently retire a ceiling-settled row from this
      // watch once it's had a full extra margin window to prove itself
      // alive and hasn't. Without this, a shell that settles and never
      // writes again (the common case — it's actually done) pays a
      // `statSync` on every tick for the rest of the task's lifetime.
      if (now - (b.endedAt ?? now) > BG_SHELL_TIMEOUT_MARGIN_MS) {
        b.settleFloor = null;
        continue;
      }
      let size: number;
      try {
        size = statSync(b.outputPath).size;
      } catch {
        continue; // file gone/unreadable this tick — try again next cycle
      }
      if (size > b.settleFloor) {
        b.status = "running";
        b.endedAt = null;
        b.settleFloor = null;
        // Review fix R1 — the row just proved it's alive again; give it a
        // fresh ceiling window measured from now rather than leaving
        // `lastAppendAt` at its stale pre-settle value (which would make it
        // instantly re-eligible for the ceiling on the very next pass).
        b.lastAppendAt = now;
        await saveRow(() => toBgShellShape(b, taskId), "status");
      }
    }
  }

  /**
   * Third settle signal (see module header): match one MAIN-session-JSONL line
   * against the `tool_result` blocks whose `tool_use_id` equals a tracked
   * `running` subagent's `toolUseId` — the fallback for a synchronous
   * top-level subagent whose own transcript never gets a terminal end_turn
   * line and gets no task-notification either (see claude-session-tailer.ts's
   * `fireBackgroundTaskSettled` for that other path). A subagent discovered
   * AFTER the offset has already advanced past its tool_result (a
   * readdir-visibility race while a sibling kept the scan running) is covered
   * by `discover()` rewinding `mainOffset` to the chunk where that result was
   * read (`rewindMainScanFor`) — settles are idempotent, so re-reading old
   * lines is harmless.
   *
   * W2 — async-stub guard. When `Agent(run_in_background: true)` launches a
   * subagent, claude writes an IMMEDIATE `tool_result` for the launching
   * `tool_use` whose `toolUseResult` is `{ isAsync:true,
   * status:"async_launched", agentId, … }` — not a completion, just an
   * acknowledgement that the background agent started. Ground truth verified
   * live: `{"type":"user","message":{...content:[{type:"tool_result",
   * tool_use_id,...}]},"toolUseResult":{"isAsync":true,
   * "status":"async_launched","agentId":"...",...}}`. This function has no
   * stub guard prior to W2 — every `running` row whose `toolUseId` happens to
   * match is settled `completed` on this stub alone, while the agent is still
   * working (the false-settle root-caused as D1 in the plan doc). The guard
   * below keys on the STRUCTURAL `toolUseResult.status === "async_launched"`
   * marker, never the human-readable text (which is not a stable contract) —
   * and on a match, does NOT settle: it marks the row `isAsync` and retires
   * its `toolUseId` instead, since a REAL `tool_result` will never arrive for
   * an async agent (retiring prevents the stub — or a resend of it on replay
   * — from ever being mis-read as a completion again). From there the row's
   * only remaining settle paths are the task-notification backstop (W3) and
   * the staleness backstop (W4).
   *
   * Fix 5 — the stub guard is now CORRELATED per candidate, not just derived
   * once for the whole line: a `toolUseResult.status === "async_launched"`
   * line is only treated as the launch stub for a given candidate `fs` when
   * `toolUseResult.agentId` is either absent OR equals `fs.subagentId` — the
   * stub's `agentId` field IS the subagent row's own id (verified live), so
   * this is the correlation key, not just the shape. A candidate that doesn't
   * match (a coincidental substring hit for a DIFFERENT agent's stub sharing
   * this batch) falls through to normal settle handling instead of being
   * wrongly marked async.
   */
  async function scanLineForToolResult(line: string, pending: FileState[]): Promise<void> {
    // Cheap prefilter before any JSON.parse: the launching `tool_use` line
    // and a `<tool-use-id>` notification tag also contain this id string,
    // so a substring hit is NOT sufficient on its own — it only narrows
    // which lines are worth the strict parse below.
    //
    // Fix 6 — `fs.toolUseId != null` is required BEFORE the substring check.
    // `pending` is built once per `scanMainSignals` call and shared across
    // every line in the batch; a candidate's `toolUseId` can be retired to
    // `null` mid-scan (the async-stub branch below does exactly that), and
    // without this guard `line.includes(fs.toolUseId!)` would coerce `null`
    // to the string `"null"` and match every later line that happens to
    // contain that four-character substring — a false-positive candidate on
    // every subsequent line of the batch.
    const candidates = pending.filter((fs) => fs.toolUseId != null && line.includes(fs.toolUseId));
    if (candidates.length === 0) return;

    let parsed: { type?: unknown; message?: { content?: unknown }; toolUseResult?: unknown };
    try {
      parsed = JSON.parse(line);
    } catch {
      return; // one bad line must not abort the scan of the rest
    }
    if (parsed.type !== "user") return;
    const content = parsed.message?.content;
    if (!Array.isArray(content)) return;
    const tr = parsed.toolUseResult;
    const trObj = tr && typeof tr === "object" ? (tr as Record<string, unknown>) : null;
    const stubStatus = trObj?.status === "async_launched";
    const stubAgentId = typeof trObj?.agentId === "string" ? trObj.agentId : undefined;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as { type?: unknown; tool_use_id?: unknown };
      if (b.type !== "tool_result") continue;
      for (const fs of candidates) {
        if (b.tool_use_id !== fs.toolUseId) continue;
        // Fix 5 — correlate the stub to THIS candidate specifically.
        const isStubForThisCandidate = stubStatus && (stubAgentId === undefined || stubAgentId === fs.subagentId);
        if (isStubForThisCandidate) {
          fs.isAsync = true;
          fs.toolUseId = null;
        } else {
          await settleSubagentById(fs.subagentId, "completed");
        }
      }
    }
  }

  /**
   * Workflow LAUNCH detection: a `user` line whose `toolUseResult` is the
   * `/workflow` tool's immediate `async_launched` stub. Everything the
   * container row needs is in that payload — `taskId` (the row PK, and the id
   * the completion notification will carry), `transcriptDir` (where its agents
   * write), and a human label (`workflowName`, falling back to `summary`).
   */
  async function scanLineForWorkflowLaunch(line: string): Promise<void> {
    // Two cheap substring prefilters before the parse — the overwhelming
    // majority of main-JSONL lines have neither.
    if (!line.includes("local_workflow") || !line.includes("async_launched")) return;
    let parsed: {
      type?: unknown;
      message?: { content?: unknown };
      toolUseResult?: unknown;
    };
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const r = parsed.toolUseResult;
    if (!r || typeof r !== "object") return;
    const res = r as Record<string, unknown>;
    if (res.taskType !== "local_workflow" || res.status !== "async_launched") return;
    const id = typeof res.taskId === "string" ? res.taskId : null;
    const dir = typeof res.transcriptDir === "string" ? res.transcriptDir : null;
    // Without both of these there is nothing to hold or to watch — a layout
    // change that drops either degrades to today's (untracked) behavior
    // rather than creating a half-formed row.
    if (!id || !dir) return;
    const description =
      (typeof res.workflowName === "string" ? res.workflowName : null) ??
      (typeof res.summary === "string" ? res.summary : null);

    // The enclosing `tool_result` block's id — the launching Workflow tool_use.
    let toolUseId: string | null = null;
    const content = parsed.message?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as { type?: unknown; tool_use_id?: unknown };
        if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
          toolUseId = b.tool_use_id;
          break;
        }
      }
    }
    await registerWorkflowContainer(id, dir, description, toolUseId);
  }

  /**
   * COMPLETION notification detection — the restart-safe backstop, generalized
   * (W3) beyond just workflow containers. A live session settles a container
   * through the session tailer's `<task-notification>` handler (`settleSubagentById`
   * by `<task-id>`, which IS the container PK, so that path needed no
   * changes); but after boot reconciliation only this watcher is armed — no
   * live tailer — so the same notification has to be recognised here too.
   * Both on-disk shapes (the `queue-operation` enqueue line and the synthetic
   * `user` message) embed the tag verbatim, so one regex covers both.
   *
   * Superseded rationale: earlier, a `<task-id>` naming a regular (non-
   * workflow) background subagent was deliberately left to "the existing
   * paths" — the reasoning being that the session tailer's own live dispatch
   * (`fireBackgroundTaskSettled`) would catch it. That reasoning doesn't
   * survive a restart: the session tailer's dispatch is one-shot and dedup'd, never
   * re-issued on reattach, so once the session tailer that originally would have
   * seen it is gone, NOTHING settles that row's live notification ever again
   * — this scan is the only restart-safe path left for an async agent. It is
   * now safe to widen the match to `files` (ordinary tracked rows) as well as
   * `workflows` (containers): with W1's replay floor in place, a settle this
   * scan performs can no longer be undone by a later replay resurrecting the
   * row, which is what made the old narrower scope a deliberate, necessary
   * caution rather than an oversight.
   *
   * Only ids this watcher already tracks as `running` — container OR regular
   * row — are settled; an unrelated id is left alone.
   *
   * BOTH tags are required in the prefilter, not just `<task-id>`: settling a
   * row here is otherwise irreversible in the same tick (a later launch line
   * for a known container id early-returns in `registerWorkflowContainer`),
   * so a line that merely mentions a task id — an assistant message quoting a
   * notification back, a future launch blurb embedding the tag — must not be
   * enough to release the hold. Requiring the enclosing `<task-notification>`
   * marker, which both real on-disk shapes carry verbatim, keeps the match
   * anchored to an actual notification payload.
   *
   * Fix 9 — the notification's `<status>` is now parsed when present:
   * `completed`, `failed`, `killed` and `stopped` all mean "this agent/
   * workflow is over" and settle as before (plan assumption A4, extended to
   * regular rows by the same logic); an UNKNOWN status value is treated
   * conservatively — skip the settle and log once, rather than guess, since a
   * future claude release could introduce a non-terminal status this code
   * doesn't know about yet; an ABSENT `<status>` tag still settles
   * unconditionally, preserving back-compat with on-disk shapes (and older
   * fixture lines) that never carried one.
   *
   * Settles performed here pass `source: "receipt"` (fix 4) to
   * `settleSubagentById` — this scan only ever fires on an actual
   * `<task-notification>` payload, the harness's own authoritative
   * completion receipt, so a row it settles should resist resurrection by a
   * trailing non-`user` line the way an inferred (`checkDone`/`checkStale`/
   * real-`tool_result`) settle does not.
   *
   * Finding #4 (code review) — the `monitors` lookup and dispatch now runs
   * BEFORE the unknown-`<status>` guard, not after. A Monitor owns its own
   * complete terminal-vs-activity rule end-to-end
   * (`parseMonitorNotificationBlock`, which inspects `<status>` itself — see
   * the module header's "Monitors" section) and is the ONE kind here for
   * which an "unrecognised `<status>`" is not a reason to skip anything: fix
   * 9's guard below only makes sense for a kind whose ENTIRE settle decision
   * is "does `<status>` say terminal" — for those kinds, an unknown value is
   * correctly treated as "can't tell, don't guess". A Monitor's notification
   * envelope, by contrast, is defined to ALSO carry ordinary ACTIVITY (most
   * of its notifications aren't completions at all), so before this fix a
   * Monitor event whose `<status>` happened to be an unrecognised value (a
   * hypothetical future harness status this code doesn't know about yet, or
   * any garbage value) was silently DROPPED by the guard's `continue` —
   * never reaching `applyMonitorNotification` at all, so `lastActivityAt`
   * never advanced and the event was never persisted to the tab. Moving
   * monitors above the guard fixes this: they always reach their own rule,
   * and any `<status>` they can't interpret as terminal is correctly folded
   * into activity by `parseMonitorNotificationBlock` rather than discarded.
   * The guard itself is UNCHANGED for every other kind — workflow
   * containers, plain rows, and bg shells still skip (and log) on an
   * unrecognised `<status>` exactly as before.
   */
  async function scanLineForTaskNotification(line: string): Promise<void> {
    if (!line.includes("<task-notification>") || !line.includes("<task-id>")) return;
    // Finding #5 — the enclosing line's own `timestamp`, read once per line
    // (not once per notification block — every block on one batched line
    // shares the same enclosing envelope) and threaded into
    // `applyMonitorNotification` to bucket its dedup key. `null` when
    // absent/unparseable, which `persistMonitorEvent` treats as "no bucket,
    // hash-only key" — today's pre-fix behavior.
    const lineTimestampMs = extractLineTimestampMs(line);
    // Match each whole `<task-notification>…</task-notification>` block, not
    // just each `<task-id>` tag: fix 9 needs each notification's OWN
    // `<status>`, and a batched enqueue line can carry more than one
    // notification. `matchAll` with a non-greedy body (`[\s\S]*?`) covers
    // multiple blocks on one line without the first block's match swallowing
    // the rest.
    for (const nm of line.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
      const body = nm[1]!;
      const idMatch = /<task-id>([^<]+)<\/task-id>/.exec(body);
      if (!idMatch) continue;
      const id = idMatch[1]!.trim();

      // Finding #4 — dispatch to a tracked monitor BEFORE the
      // unknown-`<status>` guard below; see this function's doc for why.
      // Mirrors the `bgShells` branch's posture of "never call
      // `settleSubagentById` unconditionally" — an ordinary Monitor event is
      // activity, not completion, and `applyMonitorNotification` is the one
      // place that owns that distinction; this is just the dispatch to it.
      const mon = monitors.get(id);
      if (mon) {
        // The scan works on raw line text; decode the fragment so the hash
        // and the persisted event text match what the live path sees.
        await applyMonitorNotification(id, decodeJsonStringFragment(body), lineTimestampMs);
        continue;
      }

      const statusMatch = /<status>([^<]+)<\/status>/.exec(body);
      const statusRaw = statusMatch ? statusMatch[1]!.trim() : null;
      if (statusRaw !== null && !TERMINAL_NOTIFICATION_STATUSES.has(statusRaw)) {
        console.error(
          `[claude-subagents] task-notification for id ${id} has unrecognised <status>"${statusRaw}"> — skipping settle`,
        );
        continue;
      }

      const w = workflows.get(id);
      if (w) {
        if (w.status === "running") await settleSubagentById(id, "completed", "receipt");
        continue;
      }
      // Not a container id this watcher knows — check whether it names an
      // ordinary tracked subagent/workflow-agent row instead (the W3
      // widening). `files.get` is a plain map lookup, so trying it
      // unconditionally for every id costs nothing on the common case where
      // the id matches neither.
      const fs = files.get(id);
      if (fs && fs.status === "running") {
        await settleSubagentById(id, "completed", "receipt");
        continue;
      }
      // Nor a `files` row — check `bgShells` (a bg shell's `backgroundTaskId`
      // IS the notification's `<task-id>`, see the module header's
      // "Background shells" section). The SETTLE call keeps the same
      // idempotent-and-`running`-only posture as the two lookups above, but
      // review fix R2: the receipt LATCH just below it is unconditional on
      // `b.status`. `checkBgShellCeiling` can mark a row `completed` (in
      // memory AND in the DB) before this notification ever arrives; when
      // that's already happened, `settleSubagentById` → `markSettledById`
      // finds no `running` row to transition, returns `changed: false`, and
      // never reaches `syncSettled` — so without a direct latch here,
      // `receiptSettled` would stay `false` and `settleFloor` would stay
      // set, leaving the row open to a spurious flip-back the next time the
      // shell's process flushes its final buffered output, resurrecting a
      // row the harness has already authoritatively closed out.
      const b = bgShells.get(id);
      if (b) {
        b.receiptSettled = true;
        b.settleFloor = null;
        if (b.status === "running") await settleSubagentById(id, "completed", "receipt");
      }
    }
  }

  /**
   * Background-shell LAUNCH detection, half 1 of 2: an assistant `tool_use`
   * block for `Bash` with `input.run_in_background === true`. Its own line
   * carries only the tool_use id + description/timeout — the id that
   * actually PKs the row (`backgroundTaskId`) doesn't exist yet; claude mints
   * it on the immediate stub `tool_result` that follows in a LATER main-JSONL
   * line (`scanLineForBgShellStub`). So this half only remembers
   * `{description, timeoutMs}` under the tool_use id, in `bgShellPending`, for
   * the stub half to pick up once it arrives.
   *
   * Verified live shape (see the plan doc):
   *   {"type":"assistant","message":{"content":[{"type":"tool_use",
   *    "id":…,"name":"Bash","input":{"command":…,"description":…,
   *    "timeout":600000,"run_in_background":true}}]}}
   */
  function scanLineForBgShellLaunch(line: string): void {
    // Cheap prefilter before any JSON.parse — the overwhelming majority of
    // main-JSONL lines don't mention this substring at all.
    if (!line.includes("run_in_background")) return;
    let parsed: { type?: unknown; message?: { content?: unknown } };
    try {
      parsed = JSON.parse(line);
    } catch {
      return; // one bad line must not abort the scan of the rest
    }
    if (parsed.type !== "assistant") return;
    const content = parsed.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as { type?: unknown; id?: unknown; name?: unknown; input?: unknown };
      if (b.type !== "tool_use" || b.name !== "Bash" || typeof b.id !== "string") continue;
      const input = b.input && typeof b.input === "object" ? (b.input as Record<string, unknown>) : null;
      if (!input || input.run_in_background !== true) continue;
      // Prune the oldest entry before inserting a new one once at the cap —
      // see `BG_SHELL_PENDING_MAX`'s doc.
      if (!bgShellPending.has(b.id) && bgShellPending.size >= BG_SHELL_PENDING_MAX) {
        const oldest = bgShellPending.keys().next().value;
        if (oldest !== undefined) bgShellPending.delete(oldest);
      }
      bgShellPending.set(b.id, {
        description: typeof input.description === "string" ? input.description : null,
        timeoutMs: typeof input.timeout === "number" ? input.timeout : null,
      });
    }
  }

  /**
   * Background-shell LAUNCH detection, half 2 of 2: the immediate stub
   * `tool_result` claude writes the moment a `Bash(run_in_background:true)`
   * call is accepted. Verified live shape (see the plan doc):
   *   {"type":"user","message":{"content":[{"type":"tool_result",
   *    "tool_use_id":…,"content":"Command running in background with ID:
   *    <id>. Output is being written to: <path>. You will be notified when
   *    it completes.","is_error":false}]},"toolUseResult":{"stdout":"",
   *    "stderr":"","interrupted":false,"backgroundTaskId":"<id>"}}
   * `backgroundTaskId` IS the row PK — the same id both the LIVE orchestrator
   * dispatch (`setBackgroundTaskSettledHandler`) and
   * `scanLineForTaskNotification`'s widened lookup above key off unchanged,
   * so creating the row under that id is all that's needed to wire up both
   * settle paths with zero further changes to either.
   *
   * Row creation must NEVER depend on the human-readable output-path parse
   * below — that text is explicitly not a stable contract (see the module
   * header). A regex miss still creates the row with `outputPath: null`,
   * which only costs the live tab its content, never the hold. Review fix
   * R8 — the path regex now tolerates spaces in the path (e.g. a workdir
   * under "My Project"), matching everything up to the LAST `.output`
   * boundary instead of stopping at the first whitespace run.
   *
   * Replay safety: a replayed stub for an id already in `bgShells`
   * (rehydrated from the DB, or created earlier this same process) early-
   * returns — mirrors `registerWorkflowContainer`'s idempotence posture. A
   * settled row must never be resurrected by its own replayed launch stub.
   * Review fix R7 — the correlated `tool_use_id`'s `bgShellPending` entry is
   * now consumed on that early return too: a replayed stub still
   * names a real launch's pending entry, and leaving it behind wastes one of
   * `BG_SHELL_PENDING_MAX`'s 50 slots permanently (nothing will ever consume
   * it again) and can evict a genuinely live pending launch once the cap is
   * hit.
   *
   * Review fix R6 — on a coalesced user line carrying MULTIPLE tool_result
   * blocks (e.g. two backgrounded commands acknowledged in the same turn),
   * blindly taking the FIRST block risked correlating this stub against the
   * WRONG launch: wrong description/timeout pulled from `bgShellPending`,
   * the wrong pending entry deleted (stranding the real one), and the
   * output-path regex run over unrelated text. Now every tool_result block
   * is considered and the best match wins: prefer the block whose own
   * `content` string names THIS stub's `backgroundTaskId` (`id`, resolved
   * above) — the strongest signal, since claude's stub text always echoes
   * the id it just minted — then a block whose `tool_use_id` is a launch
   * this watcher is actually waiting on (`bgShellPending`); only when
   * neither matches (unexpected content shape, or the pending entry was
   * already lost) does it fall back to the first block, same as before this
   * fix.
   *
   * Review fix R5 — `startedAt` (and the initial `lastAppendAt`) now prefer
   * the JSONL line's own top-level `timestamp` (an ISO string present on
   * real main-JSONL lines) over `Date.now()`. A stub replayed on restart is
   * being SCANNED now but was WRITTEN whenever claude actually launched the
   * shell; using the scan time would hand an hours-old (or already-finished)
   * shell a fresh full ceiling window, wrongly pulling its task back into
   * `running`. Falls back to `Date.now()` when the field is missing or
   * doesn't parse to a sane past instant (defensive — not expected to fail
   * on the verified live shape).
   */
  async function scanLineForBgShellStub(line: string): Promise<void> {
    if (!line.includes("backgroundTaskId")) return;
    let parsed: {
      type?: unknown;
      message?: { content?: unknown };
      toolUseResult?: unknown;
      timestamp?: unknown;
    };
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (parsed.type !== "user") return;
    const tr = parsed.toolUseResult;
    const trObj = tr && typeof tr === "object" ? (tr as Record<string, unknown>) : null;
    const id = typeof trObj?.backgroundTaskId === "string" ? trObj.backgroundTaskId : null;
    if (!id) return;

    // Review fix R6 — collect EVERY tool_result block instead of taking the
    // first one, then pick the best match (see the doc above).
    const content = parsed.message?.content;
    const toolResultBlocks: { toolUseId: string | null; content: string | null }[] = [];
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const cb = block as { type?: unknown; tool_use_id?: unknown; content?: unknown };
        if (cb.type !== "tool_result") continue;
        toolResultBlocks.push({
          toolUseId: typeof cb.tool_use_id === "string" ? cb.tool_use_id : null,
          content: typeof cb.content === "string" ? cb.content : null,
        });
      }
    }
    const chosen =
      toolResultBlocks.find((r) => r.content !== null && r.content.includes(id)) ??
      toolResultBlocks.find((r) => r.toolUseId !== null && bgShellPending.has(r.toolUseId)) ??
      toolResultBlocks[0] ??
      null;
    const toolUseId = chosen?.toolUseId ?? null;
    const contentText = chosen?.content ?? null;

    // Review fix R7 — the pending entry is consumed on the replay early-return
    // below too (see the doc above for why). The lookup comes first: if it
    // fails, this line is read again and still needs the entry.
    const known = bgShells.has(id);
    const runId = known ? null : await resolveRunId(taskId);
    const pending = toolUseId ? bgShellPending.get(toolUseId) : undefined;
    if (toolUseId) bgShellPending.delete(toolUseId);

    if (known) return; // replay of an already-known id — see doc above

    // Best-effort output-path parse — see the doc above for why a miss must
    // never block row creation. Review fix R8 — tolerates spaces in the
    // path: matches everything up to the LAST `.output`, not up to the
    // first whitespace run.
    const pathMatch = contentText
      ? /Output is being written to:\s*(.+?\.output)(?=[.\s]|$)/.exec(contentText)
      : null;
    const outputPath = pathMatch ? pathMatch[1]! : null;

    // Same defensive skip `discover()`/`registerWorkflowContainer` make — no
    // run to attach events to. In practice a live session always has one.
    if (!runId) return;

    const now = Date.now();
    // Review fix R5 — prefer the line's own timestamp over the scan-time
    // `now` for `startedAt`/initial `lastAppendAt` (see the doc above).
    const lineTs = typeof parsed.timestamp === "string" ? Date.parse(parsed.timestamp) : NaN;
    const startedAt = Number.isFinite(lineTs) && lineTs > 0 && lineTs <= now ? lineTs : now;
    const b: BgShellState = {
      id,
      runId,
      toolUseId,
      description: pending?.description ?? null,
      timeoutMs: pending?.timeoutMs ?? null,
      outputPath,
      offset: 0,
      status: "running",
      startedAt,
      endedAt: null,
      lastAppendAt: startedAt,
      settleFloor: null,
      receiptSettled: false,
    };
    bgShells.set(id, b);
    lastChangeAt = Date.now();
    await saveRow(() => toBgShellShape(b, taskId), "new");
  }

  /**
   * Monitor LAUNCH detection, half 1 of 2: an assistant `tool_use` block for
   * `Monitor`. Its own line carries only the tool_use id + description/
   * timeout_ms/persistent — the id that actually PKs the row (the launch
   * stub's `taskId`) doesn't exist yet; claude mints it on the immediate stub
   * `tool_result` that follows in a LATER main-JSONL line
   * (`scanLineForMonitorStub`). So this half only remembers
   * `{description, timeoutMs, persistent}` under the tool_use id, in
   * `monitorPending`, for the stub half to pick up once it arrives. Mirrors
   * `scanLineForBgShellLaunch` exactly.
   *
   * Verified live shape (see the module header's "Monitors" section):
   *   {"type":"assistant","message":{"content":[{"type":"tool_use",
   *    "id":…,"name":"Monitor","input":{"command":…,"description":…,
   *    "timeout_ms":1500000,"persistent":false}}]}}
   */
  function scanLineForMonitorLaunch(line: string): void {
    // Cheap prefilter before any JSON.parse — the overwhelming majority of
    // main-JSONL lines don't mention this substring at all.
    if (!line.includes('"name":"Monitor"')) return;
    let parsed: { type?: unknown; message?: { content?: unknown } };
    try {
      parsed = JSON.parse(line);
    } catch {
      return; // one bad line must not abort the scan of the rest
    }
    if (parsed.type !== "assistant") return;
    const content = parsed.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as { type?: unknown; id?: unknown; name?: unknown; input?: unknown };
      if (b.type !== "tool_use" || b.name !== "Monitor" || typeof b.id !== "string") continue;
      const input = b.input && typeof b.input === "object" ? (b.input as Record<string, unknown>) : null;
      // Prune the oldest entry before inserting a new one once at the cap —
      // see `MONITOR_PENDING_MAX`'s doc.
      if (!monitorPending.has(b.id) && monitorPending.size >= MONITOR_PENDING_MAX) {
        const oldest = monitorPending.keys().next().value;
        if (oldest !== undefined) monitorPending.delete(oldest);
      }
      // Description prefers the model's own `input.description`; falls back
      // to the command, truncated, so a monitor tab is never unlabelled.
      const rawDescription = typeof input?.description === "string" ? input.description : null;
      const rawCommand = typeof input?.command === "string" ? input.command : null;
      const description =
        rawDescription ?? (rawCommand !== null
          ? (rawCommand.length > 80 ? `${rawCommand.slice(0, 80)}…` : rawCommand)
          : null);
      monitorPending.set(b.id, {
        description,
        timeoutMs: typeof input?.timeout_ms === "number" ? input.timeout_ms : null,
        persistent: typeof input?.persistent === "boolean" ? input.persistent : null,
      });
    }
  }

  /**
   * Monitor LAUNCH detection, half 2 of 2: the immediate stub `tool_result`
   * claude writes the moment a `Monitor` call is accepted. Verified live
   * shape (see the module header's "Monitors" section):
   *   {"type":"user","message":{"content":[{"tool_use_id":…,
   *    "type":"tool_result","content":"Monitor started (task bvkdtb50u,
   *    timeout 1500000ms). You will be notified on each event. Keep working
   *    — do not poll or sleep. …"}]},"toolUseResult":{"taskId":"bvkdtb50u",
   *    "timeoutMs":1500000,"persistent":false},
   *    "timestamp":"2026-08-24T17:29:33.236Z"}
   * `toolUseResult.taskId` IS the row PK — the same id every later
   * `<task-notification>` for this monitor carries in its `<task-id>` tag,
   * which is what `scanLineForTaskNotification`'s `monitors` lookup and
   * `handleBackgroundTaskNotification`'s live dispatch both key off
   * unchanged. Row creation must NEVER depend on the human-readable
   * "Monitor started" text alone — the prefilter below only uses it to
   * narrow which lines are worth a full parse; the structural
   * `toolUseResult.taskId` field is what actually creates the row.
   *
   * `timeoutMs`/`persistent` prefer the `monitorPending` entry (the launch
   * line's own `input.timeout_ms`/`input.persistent`) and fall back to the
   * stub's own `toolUseResult.timeoutMs`/`toolUseResult.persistent` — a
   * belt-and-braces source for the same values, present on the verified
   * live shape, in case the launch half's line was ever missed (a
   * replay-window edge, a future ordering change).
   *
   * Mirrors `scanLineForBgShellStub`'s R6/R7 postures: every tool_result
   * block on a coalesced `user` line is considered (best match: the block
   * whose own `content` names this stub's `taskId`, else a block whose
   * `tool_use_id` is a launch this watcher is waiting on, else the first
   * block) and the matched `monitorPending` entry is consumed BEFORE the
   * replay early-return, so a replayed stub can't permanently strand a slot
   * of the pending map's cap.
   */
  async function scanLineForMonitorStub(line: string): Promise<void> {
    if (!line.includes('"taskId"') || !line.includes("Monitor started")) return;
    let parsed: {
      type?: unknown;
      message?: { content?: unknown };
      toolUseResult?: unknown;
      timestamp?: unknown;
    };
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (parsed.type !== "user") return;
    const tr = parsed.toolUseResult;
    const trObj = tr && typeof tr === "object" ? (tr as Record<string, unknown>) : null;
    const id = typeof trObj?.taskId === "string" ? trObj.taskId : null;
    if (!id) return;

    const content = parsed.message?.content;
    const toolResultBlocks: { toolUseId: string | null; content: string | null }[] = [];
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const cb = block as { type?: unknown; tool_use_id?: unknown; content?: unknown };
        if (cb.type !== "tool_result") continue;
        toolResultBlocks.push({
          toolUseId: typeof cb.tool_use_id === "string" ? cb.tool_use_id : null,
          content: typeof cb.content === "string" ? cb.content : null,
        });
      }
    }
    const chosen =
      toolResultBlocks.find((r) => r.content !== null && r.content.includes(id)) ??
      toolResultBlocks.find((r) => r.toolUseId !== null && monitorPending.has(r.toolUseId)) ??
      toolResultBlocks[0] ??
      null;
    const toolUseId = chosen?.toolUseId ?? null;

    // Consume the pending entry on the replay early-return too, but only after
    // the lookup — mirrors `scanLineForBgShellStub`'s review fix R7.
    const known = monitors.has(id);
    const runId = known ? null : await resolveRunId(taskId);
    const pending = toolUseId ? monitorPending.get(toolUseId) : undefined;
    if (toolUseId) monitorPending.delete(toolUseId);

    if (known) return; // replay of an already-known id

    if (!runId) return; // same defensive skip every other launch scan makes

    const now = Date.now();
    // Prefer the line's own timestamp over the scan-time `now` for
    // `startedAt`/initial `lastActivityAt` — mirrors `scanLineForBgShellStub`'s
    // review fix R5 (a stub replayed on restart was WRITTEN whenever claude
    // actually launched the monitor, not when this scan happens to run).
    const lineTs = typeof parsed.timestamp === "string" ? Date.parse(parsed.timestamp) : NaN;
    const startedAt = Number.isFinite(lineTs) && lineTs > 0 && lineTs <= now ? lineTs : now;
    const m: MonitorState = {
      id,
      runId,
      toolUseId,
      description: pending?.description ?? null,
      timeoutMs: pending?.timeoutMs ?? (typeof trObj?.timeoutMs === "number" ? trObj.timeoutMs : null),
      persistent: pending?.persistent ?? (typeof trObj?.persistent === "boolean" ? trObj.persistent : null),
      status: "running",
      startedAt,
      endedAt: null,
      lastActivityAt: startedAt,
      ceilingSettled: false,
      receiptSettled: false,
    };
    monitors.set(id, m);
    lastChangeAt = Date.now();
    await saveRow(() => toMonitorShape(m, taskId), "new");
  }

  /**
   * The ONE monitor-aware receipt rule (see the module header's "Monitors"
   * section and `parseMonitorNotificationBlock`'s doc): apply a
   * `<task-notification>` naming a tracked monitor `id`. `body` may be
   * either a multi-block payload or an already-unwrapped single block — see
   * `extractNotificationBlockForId`. Returns whether the notification was
   * TERMINAL (i.e. settled the row this call); `false` for both "not
   * terminal — just activity" and "id not tracked here at all / no matching
   * block", so the return value alone is NOT the right way to distinguish
   * those two — callers that need to (`handleBackgroundTaskNotification`'s
   * routing) check `monitors.has(id)` (or the handle's `hasMonitor`) FIRST.
   *
   * `lineTimestampMs` (finding #5) — the enclosing main-JSONL line's own
   * `timestamp`: `scanLineForTaskNotification` reads it off the raw line,
   * and the live orchestrator dispatch forwards the one the session tailer parsed
   * (`handleBackgroundTaskNotification`'s fourth argument), so both paths
   * bucket the same line under the same dedup key. Threaded straight
   * through to `persistMonitorEvent`; `undefined`/`null` falls back to that
   * function's hash-only key.
   */
  async function applyMonitorNotification(id: string, body: string, lineTimestampMs?: number | null): Promise<boolean> {
    const m = monitors.get(id);
    if (!m) return false;
    const block = extractNotificationBlockForId(body, id);
    if (block === null) return false;
    const { isTerminal, eventText } = parseMonitorNotificationBlock(block);
    if (eventText) await persistMonitorEvent(m.runId, taskId, id, block, eventText, isTerminal, lineTimestampMs);

    if (isTerminal) {
      // Unconditional receipt latch, mirroring `scanLineForTaskNotification`'s
      // bg-shell branch (review fix R2): even if `checkMonitorCeiling` already
      // settled this row `completed` before the notification arrived, latching
      // `receiptSettled` here keeps a later stray line from ever flipping it
      // back — the harness's own authoritative receipt outranks the guess.
      m.receiptSettled = true;
      if (m.status === "running") await settleSubagentById(id, "completed", "receipt");
      return true;
    }

    // Activity: bump the ceiling's anchor, and flip a ceiling-settled
    // (never receipt-settled) row back to `running` — the ceiling was only
    // a guess, and this event proves it wrong. Mirrors
    // `checkBgShellCeiling`'s flip-back exactly, just reactive (on the next
    // event) instead of a per-tick `statSync` watch, since a monitor has no
    // file to poll.
    m.lastActivityAt = Date.now();
    if (m.ceilingSettled && !m.receiptSettled) {
      m.status = "running";
      m.endedAt = null;
      m.ceilingSettled = false;
      // Finding #1(b) (code review) — once THIS event has proven the
      // harness's own timed deadline wrong, stop trusting that deadline: a
      // monitor that outlived its nominal `timeout_ms` is, empirically, not
      // bound by it anymore (claude re-armed it, or the deadline notification
      // was simply lost and the monitor kept right on running). Falling to
      // the activity-anchored `MONITOR_DEFAULT_STALE_MS` rule — exactly the
      // rule a REHYDRATED row uses, since a restart loses `timeoutMs`/
      // `persistent` the same way — is both correct on its own terms and
      // (paired with #1(a) above) what stops `checkMonitorCeiling`'s TIMED
      // branch from immediately re-settling this row on its very next check
      // within the same tick (the oscillation this finding is about).
      m.timeoutMs = null;
      m.persistent = null;
      await saveRow(() => toMonitorShape(m, taskId), "status");
    }
    return false;
  }

  /**
   * Bounded ceiling for a tracked Monitor (see the module header's
   * "Monitors" section) — the "the hold is bounded" half of the feature. A
   * `running` monitor produces no bytes anywhere this module can see between
   * events (no heartbeat, no file to grow), so without this a lost
   * completion notification would hold its task in `running` forever.
   *
   * TIMED (`persistent === false`, `timeoutMs` known): settle once
   * `now > startedAt + timeoutMs + MONITOR_TIMEOUT_MARGIN_MS` — claude
   * itself kills the monitor at its own deadline, so this only fires when
   * that termination's notification is lost.
   *
   * PERSISTENT, or rehydrated/unknown (`timeoutMs`/`persistent` lost across
   * a restart — never persisted): settle once
   * `now - lastActivityAt > MONITOR_DEFAULT_STALE_MS` — the same
   * activity-anchored staleness posture `checkStale`/`checkBgShellCeiling`
   * use, since a persistent monitor's lifetime legitimately spans long idle
   * gaps between events.
   *
   * Unlike `checkBgShellCeiling`, there is no per-tick flip-back watch here
   * — a monitor has no output file to `statSync`. Flip-back happens only
   * reactively, inside `applyMonitorNotification`, when a later event proves
   * a ceiling-settled row wrong.
   *
   * Finding #1(a) (code review) — the TIMED branch's deadline
   * (`startedAt + timeoutMs + MARGIN`) is otherwise IMMUTABLE: once past, it
   * stays past forever, so on the very next tick after
   * `applyMonitorNotification`'s flip-back resurrects a row, THIS check
   * would immediately re-settle it right back — an oscillation, not a bug
   * the flip-back logic alone can prevent (the bg-shell "review fix R1"
   * class of bug, recurring here for a deadline instead of an offset). The
   * fix requires a MARGIN of actual silence too
   * (`now - lastActivityAt > MONITOR_TIMEOUT_MARGIN_MS`), not just the
   * deadline having elapsed — a monitor that's still actively firing events
   * can't be silent long enough to satisfy this even once its nominal
   * deadline has passed. Paired with fix #1(b) below (nulling `timeoutMs`/
   * `persistent` on flip-back, so a resurrected row falls out of this
   * TIMED branch entirely on its very next check), this closes the
   * oscillation for good rather than just narrowing its window.
   */
  async function checkMonitorCeiling(now: number): Promise<void> {
    if (sdkOwned(taskId)) return; // the host's task list decides, never a ceiling (plan §7.8)
    for (const m of monitors.values()) {
      if (m.status !== "running") continue;
      const timed = m.persistent === false && m.timeoutMs != null;
      const expired = timed
        ? now > m.startedAt + m.timeoutMs! + MONITOR_TIMEOUT_MARGIN_MS &&
          now - m.lastActivityAt > MONITOR_TIMEOUT_MARGIN_MS
        : now - m.lastActivityAt > MONITOR_DEFAULT_STALE_MS;
      if (!expired) continue;
      m.status = "completed";
      m.endedAt = now;
      m.ceilingSettled = true;
      await saveRow(() => toMonitorShape(m, taskId), "status");
    }
  }

  /**
   * Single pass over the bytes appended to the MAIN session JSONL since the
   * last pass, feeding every signal this watcher derives from it: tool_result
   * correlation settles (above); when workflows are tracked, workflow launch
   * detection; when bg shells are tracked, the two-line bg-shell launch
   * correlation (`scanLineForBgShellLaunch` + `scanLineForBgShellStub`); when
   * monitors are tracked, the same two-line correlation for `Monitor`
   * (`scanLineForMonitorLaunch` + `scanLineForMonitorStub`); and the
   * generalized task-notification backstop (W3, `scanLineForTaskNotification`),
   * which now settles workflow containers, ordinary rows, AND bg shells, and
   * applies the terminal-vs-activity rule for monitors.
   *
   * One shared `mainOffset` cursor, one pass (read in bounded chunks — see
   * `MainScan`). The early return is
   * deliberately narrow: bailing on `pending.length === 0` (as this did when
   * tool_results were its only signal) would starve workflow/bg-shell/
   * notification detection on exactly the common case — a task with no
   * `toolUseId`-bearing subagent rows at all (which, post-W2, includes every
   * async subagent as soon as its launch stub is scanned). So it only
   * short-circuits when there is nothing of ANY tracked kind to look for.
   *
   * NOTE — `scanLineForTaskNotification` runs whenever EITHER `WORKFLOWS_ENABLED`
   * or bg shells are actively tracked (`BG_SHELLS_ENABLED && bgShells.size >
   * 0` — no point scanning for a notification naming a row this watcher
   * hasn't created yet), even though it also backstops plain (non-workflow)
   * async subagents whenever workflows are on. That's a deliberate
   * scope-preserving choice, not an oversight: `WORKFLOWS_ENABLED` defaults
   * on, so this covers the overwhelming majority of installs unchanged; an
   * operator who explicitly sets `AGETOR_TRACK_WORKFLOWS=0` (with bg shells
   * also off, or none yet discovered) also loses the async-notification
   * backstop for ordinary subagents (they still have the end_turn-idle and
   * staleness backstops) — a narrower rollback lever was judged preferable to
   * adding a second independent env var for one scan.
   *
   * COST NOTE — tracking workflows OR bg shells means this watcher scans the
   * main transcript on every cycle, where before (neither tracked) it usually
   * skipped the read entirely. Two things keep that bounded: the first read
   * after attach starts at most `REPLAY_WINDOW_BYTES` from the end (see the
   * clamp in `attachSubagentWatcher`), and every read after it is incremental
   * — the cursor only ever moves forward, so steady state is one `statSync`
   * plus the handful of bytes the turn actually appended. The old "a task
   * with no background agents never pays for this scan at all" property
   * survives only with both `AGETOR_TRACK_WORKFLOWS=0` and
   * `AGETOR_TRACK_BG_SHELLS=0`.
   */
  /** Cursor over one main-JSONL batch, so the scan can be sliced. A batch is
   *  everything appended since `mainOffset` when it began, read in
   *  `readChunkBytes` chunks: `lines` holds the current chunk, `more` says
   *  another chunk was already on disk past it. */
  interface MainScan {
    lines: string[];
    idx: number;
    more: boolean;
    /** The file offset the current chunk (`lines`) was read from. */
    chunkStart: number;
    /** A line of the current chunk failed: the chunk is read again. */
    failed: boolean;
    /** The failure was the database worker being down. */
    dbDown: boolean;
    /** Built once per batch and shared across its lines AND chunks (see
     *  `scanLineForToolResult`'s fix-6 note) — exactly as when the batch was
     *  one read. */
    pending: FileState[];
  }

  /** Load the next chunk of the main JSONL into `scan`, advancing `mainOffset`
   *  past its complete lines (a partial trailing line is re-read next time).
   *  `false` = nothing complete left to read. */
  function readMainChunk(scan: MainScan): boolean {
    const start = mainOffset;
    const { lines, next, more } = readAppendedLinesSync(opts.jsonlPath, start, readChunkBytes);
    scan.more = more;
    if (next === start) return false;
    mainOffset = next;
    mainScanBytesRead += next - start;
    scan.lines = lines;
    scan.idx = 0;
    scan.chunkStart = start;
    scan.failed = false;
    scan.dbDown = false;
    if (start < mainScannedFrom) mainScannedFrom = start;
    return true;
  }

  /** A line of `scan`'s chunk failed before it could register what it announces
   *  (a lookup rejected while the database worker restarted, say; a failed row
   *  WRITE never gets here, see `saveRow`): move the cursor back to the chunk's
   *  start so the next pass reads it again, since nothing else re-reads a
   *  consumed line. Re-reading is harmless (every signal is idempotent).
   *  `false` once the chunk has been read again `MAIN_CHUNK_RETRIES` times,
   *  passes that found the database worker down not counted: it is left behind,
   *  so one bad line can't hold up every signal after it. */
  function retryMainChunk(scan: MainScan): boolean {
    if (scan.chunkStart !== mainFailedChunk) mainFailures = 0;
    mainFailedChunk = scan.chunkStart;
    if (!scan.dbDown) mainFailures++;
    if (mainFailures > MAIN_CHUNK_RETRIES) {
      console.error(`[claude-subagents] main transcript chunk at ${scan.chunkStart} of task ${taskId} failed ${mainFailures} times; leaving it behind`);
      mainFailedChunk = -1;
      return false;
    }
    mainOffset = Math.min(mainOffset, scan.chunkStart);
    return true;
  }

  /** The read half of `scanMainSignals`: bail when there is nothing of any
   *  tracked kind to look for, else read the FIRST chunk of the bytes appended
   *  since `mainOffset` (later chunks are read by `stepMainScan` as each one is
   *  exhausted, so a 29 MB transcript — a measured 78 ms as one `readSync` —
   *  is never pulled in at once). `null` = nothing to scan. */
  function beginMainScan(): MainScan | null {
    const pending = [...files.values()].filter((fs) => fs.status === "running" && fs.toolUseId);
    if (pending.length === 0 && !WORKFLOWS_ENABLED && !BG_SHELLS_ENABLED && !MONITORS_ENABLED) return null;

    const scan: MainScan = { lines: [], idx: 0, more: false, chunkStart: mainOffset, failed: false, dbDown: false, pending };
    return readMainChunk(scan) ? scan : null;
  }

  /** The line-loop half of `scanMainSignals`, resumable: processes lines in
   *  order until the deadline (checked every `MAIN_SCAN_LINES_PER_CHECK`
   *  lines, and between chunks) and returns `true` when the batch — every
   *  chunk of it — is exhausted. Each call makes progress before it can
   *  return `false`: a call that finds the current chunk spent reads the next
   *  one and starts on its lines before the first deadline check. */
  async function stepMainScan(scan: MainScan, deadlineMs: number): Promise<boolean> {
    for (;;) {
      if (scan.idx >= scan.lines.length && (!scan.more || !readMainChunk(scan))) return true;
      const { lines, pending } = scan;
      while (scan.idx < lines.length) {
        const fragment = scan.idx === 0 && scan.chunkStart === windowCutAt;
        const line = lines[scan.idx++]!;
        if (line) {
          if (!fragment) noteToolResults(line, scan.chunkStart);
          try {
            await scanMainLine(line, pending);
          } catch (e) {
            // The rest of the chunk is still read now; the chunk is read again
            // on the next pass.
            if (!scan.failed && scan.chunkStart !== mainFailedChunk) {
              console.error(`[claude-subagents] main transcript line failed for task ${taskId}:`, e);
            }
            scan.failed = true;
            if (isDbWorkerError(e)) scan.dbDown = true;
          }
        }
        if (scan.idx % MAIN_SCAN_LINES_PER_CHECK === 0 && scan.idx < lines.length && performance.now() >= deadlineMs) {
          return false;
        }
      }
      // Later chunks wait for the failed one: signals are read in file order.
      if (scan.failed && retryMainChunk(scan)) return true;
      // Read cleanly at last, or as part of a chunk cut elsewhere.
      if (!scan.failed && mainFailedChunk >= scan.chunkStart && mainFailedChunk < mainOffset) mainFailedChunk = -1;
      if (scan.more && performance.now() >= deadlineMs) return false;
    }
  }

  async function scanMainLine(line: string, pending: FileState[]): Promise<void> {
    if (pending.length > 0) await scanLineForToolResult(line, pending);
    if (WORKFLOWS_ENABLED) {
      // Launch before completion: on a replay-from-0 both lines are in this
      // same batch, and in file order the launch always precedes its
      // notification — so a workflow that started and finished while agetor
      // was down is registered and then settled within one pass, never left
      // holding the card. Same ordering argument applies to the bg-shell
      // and monitor pairs below.
      await scanLineForWorkflowLaunch(line);
    }
    if (BG_SHELLS_ENABLED) {
      scanLineForBgShellLaunch(line);
      await scanLineForBgShellStub(line);
    }
    if (MONITORS_ENABLED) {
      scanLineForMonitorLaunch(line);
      await scanLineForMonitorStub(line);
    }
    if (
      WORKFLOWS_ENABLED ||
      (BG_SHELLS_ENABLED && bgShells.size > 0) ||
      (MONITORS_ENABLED && monitors.size > 0)
    ) {
      await scanLineForTaskNotification(line);
    }
  }

  /** A grown main transcript is a sign of life: every launch and every resume
   *  of a subagent starts with a line there. */
  function noteMainSize(): void {
    const size = lstatOr(opts.jsonlPath)?.size ?? -1;
    if (size === seenMainSize) return;
    seenMainSize = size;
    lastChangeAt = Date.now();
  }

  /** Note what this pass is about to list, so a change from here on is the
   *  next one's. */
  function noteSeenOnDisk(): void {
    noteMainSize();
    seenDirMtime = lstatOr(subagentsDir)?.mtimeMs ?? -1;
  }

  /** Between passes (`IDLE_PROBE_MS`): whether a subagent file may have
   *  appeared since the last pass listed the folder. */
  function changedSinceLastPass(): boolean {
    noteMainSize();
    return (lstatOr(subagentsDir)?.mtimeMs ?? -1) !== seenDirMtime;
  }

  /** One discover → tail → done-check cycle as a resumable job. Phases, in
   *  the exact order of the old synchronous `cycle()`:
   *   0. head — `saveOwedRows`, `noteSeenOnDisk`, `discover`,
   *      `discoverWorkflowAgents`
   *   1. files — tail each known file, in `readChunkBytes` chunks with a
   *      deadline check between them, so even one huge transcript is spread
   *      over several slices (`curTail` keeps the file being drained, and its
   *      drain's `batchStart`, across them)
   *   2. journals + bg shells
   *   3. main-JSONL signal scan (sliced by line, read chunk by chunk)
   *   4. `checkDone` / `checkStale` / ceilings, stamped with `nowFn()`
   *  `kind`: `"first"` is the FIRST cycle, which tails every file (even
   *  completed ones) to drain a reattach backlog; `"steady"` is the ordinary
   *  tick. A throw anywhere abandons the rest of the cycle — the old
   *  `cycle()`'s "swallow — never crash the timer" — and a `detach()` between
   *  slices abandons it too. The files phase walks the live `files.values()`
   *  iterator (like the old `for...of`), so a row added during the walk is
   *  visited and a deleted one skipped. */
  type CycleKind = "first" | "steady";
  function createCycleJob(kind: CycleKind, nowFn: () => number): CoopJob {
    // Only the initial reattach cycle forces tailing every settled file; a
    // steady one stats them, so only files whose size grew are opened/tailed.
    const tailAll = kind === "first";
    let phase = 0;
    let fileIter: IterableIterator<FileState> | null = null;
    // The file phase 1 is draining, when a deadline cut its drain short:
    // resumed first thing in the next slice. `guarded` carries the fix-3
    // backstop's per-file error swallowing across that boundary.
    let curTail: { fs: FileState; batchStart: number; guarded: boolean } | null = null;
    let mainScan: MainScan | null = null;
    let mainScanBegun = false;
    return {
      async step(deadlineMs: number): Promise<boolean> {
        if (phase >= 5) return true;
        if (detached) { phase = 5; return true; }
        try {
          if (phase === 0) {
            await saveOwedRows();
            noteSeenOnDisk();
            await discover();
            await discoverWorkflowAgents();
            fileIter = files.values();
            phase = 1;
          }
          if (phase === 1) {
            // Steady-state: only re-stat/re-read `running` files (plus a couple of
            // narrow exceptions below). Completed ones keep no per-tick cost beyond
            // fix 3's cheap `statSync`, which is how a resume re-opens them. The first
            // cycle is the exception — it tails everything to drain a reattach
            // backlog — as is a settled workflow agent whose workflow is still live
            // (`tailPastSettle`).
            for (;;) {
              if (detached) { phase = 5; return true; }
              if (curTail) {
                // Resume the file a previous slice's deadline cut short, with
                // its drain's original `batchStart` (see `tailFile`).
                const t = curTail;
                let drained = true;
                if (t.guarded) {
                  try { drained = await tailFile(t.fs, deadlineMs, t.batchStart); } catch { /* see fix 3 below */ }
                } else {
                  drained = await tailFile(t.fs, deadlineMs, t.batchStart);
                }
                if (!drained) return false;
                curTail = null;
                if (performance.now() >= deadlineMs) return false;
              }
              const nx = fileIter!.next();
              if (nx.done) { phase = 2; break; }
              const fs = nx.value;
              // Fix 2 — `fs.offset === 0` drains a row that has NEVER been read,
              // even though it isn't `running` — the born-settled (W7) case: its
              // content sits below `replayFloor` (fix 1), so draining it here can
              // never flip it back, but without this it would never be tailed at
              // all (steady-state only re-tails `running` rows) and its transcript
              // tab would render permanently empty.
              if (tailAll || fs.status === "running" || tailPastSettle(fs) || fs.offset === 0) {
                const batchStart = fs.offset;
                if (!(await tailFile(fs, deadlineMs, batchStart))) {
                  curTail = { fs, batchStart, guarded: false };
                  return false;
                }
              } else {
                // Fix 3 — post-settle resume detection: a settled regular row
                // whose transcript grew. A `statSync` per non-running row is
                // microsecond-cheap, so doing it every cycle for every settled
                // row is not a meaningful cost. Guarded: a file that vanished
                // (or is momentarily unreadable) is skipped, not treated as an
                // error — a later tick picks it up if it reappears.
                try {
                  const batchStart = fs.offset;
                  if (statSync(fs.sourcePath).size > batchStart && !(await tailFile(fs, deadlineMs, batchStart))) {
                    curTail = { fs, batchStart, guarded: true };
                    return false;
                  }
                } catch { /* file gone/unreadable this tick — try again next cycle */ }
              }
              if (performance.now() >= deadlineMs) return false;
            }
          }
          if (phase === 2) {
            await tailJournals();
            if (BG_SHELLS_ENABLED) await tailBgShells();
            phase = 3;
            if (performance.now() >= deadlineMs) return false;
          }
          if (phase === 3) {
            if (!mainScanBegun) {
              mainScanBegun = true;
              mainScan = beginMainScan();
            }
            if (mainScan && !(await stepMainScan(mainScan, deadlineMs))) return false;
            phase = 4;
            if (performance.now() >= deadlineMs) return false;
          }
          if (phase === 4) {
            const now = nowFn();
            await checkDone(now);
            await checkStale(now);
            if (BG_SHELLS_ENABLED) await checkBgShellCeiling(now);
            if (MONITORS_ENABLED) await checkMonitorCeiling(now);
            phase = 5;
          }
        } catch (e) {
          phase = 5; // never crash the timer: abandon this cycle; the next pass retries
          console.error(`[claude-subagents] watcher pass failed for task ${taskId}:`, e);
        }
        return phase >= 5;
      },
    };
  }

  // ── Pass scheduling ──────────────────────────────────────────────────────
  // At most ONE pass (a tick or a `pump`) runs per watcher at a time.
  // `withPass` serializes them; a tick that finds one in flight is skipped (the
  // next is armed when the pass ends).
  let passTail: Promise<void> = Promise.resolve();
  let passesInFlight = 0;
  async function withPass<T>(fn: () => Promise<T>, kind: CycleKind = "steady"): Promise<T> {
    const prev = passTail;
    let release!: () => void;
    passTail = new Promise<void>((resolve) => { release = resolve; });
    passesInFlight++;
    try {
      await prev;
      passStatsState.counts[kind]++;
      passStatsState.active++;
      passStatsState.maxActive = Math.max(passStatsState.maxActive, passStatsState.active);
      try {
        return await fn();
      } finally {
        passStatsState.active--;
      }
    } finally {
      passesInFlight--;
      release();
    }
  }

  /** Run a job to completion: one synchronous drain in `manual` (test) mode,
   *  else in `jobSliceMs` slices with a yield to the event loop between them. */
  async function executeJob(job: CoopJob): Promise<void> {
    if (opts.manual) {
      await job.step(Infinity);
      return;
    }
    await runJob(job);
  }

  /** One discover → tail → done-check pass. A no-op while the seed / first
   *  cycle is still pending: those own the watcher's state until they finish
   *  (see the cooperative-jobs comment). Always a cooperative job in
   *  production, queued behind any pass already running. */
  async function cycle(now: number): Promise<void> {
    if (detached || !seedDone || !firstCycleDone) return;
    await withPass(() => executeJob(createCycleJob("steady", () => now)));
  }

  async function tick(): Promise<void> {
    timer = null;
    if (detached) return;
    const now = Date.now();
    // A pass already in flight (a `pump`) covers this tick:
    // skip it rather than queue a second one behind it.
    if (passesInFlight === 0) {
      try {
        await cycle(now);
      } catch (e) {
        console.error(`[claude-subagents] tick failed for task ${taskId}:`, e);
      }
    }
    if (!detached) scheduleNext(Date.now());
  }

  /** Arm the next steady-state tick: fast while anything is running, deep-idle
   *  once nothing has changed for a while, else slow. Between two ticks that
   *  are far apart, look at the disk every `IDLE_PROBE_MS`. */
  function scheduleNext(now: number): void {
    // A live workflow CONTAINER counts as "running" for cadence purposes even
    // when no agent file is open right now: between waves it is the only thing
    // holding the card, and the next wave's files should be picked up on the
    // fast tier, not four seconds late. A `running` bg shell (or monitor) is
    // the same case between its launch and its settle — there is no file to
    // open at all.
    const anyRunning =
      [...files.values()].some((f) => f.status === "running") ||
      [...workflows.values()].some((w) => w.status === "running") ||
      [...bgShells.values()].some((b) => b.status === "running") ||
      [...monitors.values()].some((m) => m.status === "running");
    let delay: number;
    // A row or a chunk of the main transcript that still has to be repaired is
    // unfinished work too, even when nothing in memory runs any more.
    if (anyRunning || owedRows.size > 0 || mainFailedChunk >= 0) {
      delay = FAST_POLL_MS;
    } else if (now - lastChangeAt >= DEEP_IDLE_AFTER_MS) {
      // Nothing is running and nothing changed for DEEP_IDLE_AFTER_MS — drop
      // to the 10s deep-idle cadence even when completed subagents exist.
      delay = DEEP_IDLE_POLL_MS;
    } else {
      delay = SLOW_POLL_MS;
    }
    const dueAt = performance.now() + delay;
    const arm = (): void => {
      timer = setTimeout(() => {
        timer = null;
        if (detached) return;
        if (performance.now() >= dueAt || changedSinceLastPass()) void tick();
        else if (delay === DEEP_IDLE_POLL_MS && Date.now() - lastChangeAt < DEEP_IDLE_AFTER_MS) scheduleNext(Date.now());
        else arm();
      }, Math.min(Math.max(0, dueAt - performance.now()), IDLE_PROBE_MS));
    };
    arm();
  }

  // ── Job state + driver ───────────────────────────────────────────────────
  let seedDone = false;
  let firstCycleDone = false;
  let seedPromise: Promise<void> = Promise.resolve();
  let delayResolve: (() => void) | null = null;
  let resolveReady!: () => void;
  let resolveSettled!: () => void;
  const ready = new Promise<void>((resolve) => { resolveReady = resolve; });
  const settled = new Promise<void>((resolve) => { resolveSettled = resolve; });

  /** The run a stall is attributed to (`beginLagLabel` context): the caller's,
   *  else the task's current run, looked up once at the first job. */
  let lagRunId: string | undefined = opts.runId;
  let lagRunResolved = opts.runId !== undefined;
  async function resolveLagRun(): Promise<void> {
    if (lagRunResolved) return;
    lagRunResolved = true;
    try { lagRunId = (await tasks.get(taskId))?.runId ?? undefined; } catch { /* attribution is best-effort */ }
  }
  function lagContext(): { taskId: string; runId?: string } {
    return lagRunId ? { taskId, runId: lagRunId } : { taskId };
  }

  // The lag label covers ONLY actual attach work: begun at the start of a work
  // slice, ended when the slice ends, and also ended while the slice awaits
  // the transcript worker (`idle`). A stall is attributed to
  // this watcher only when it overlaps a slice, never because it landed in a
  // yield or between ticks. The monitor's sampler reports a stall on a later
  // loop turn, but it attributes by each label's recorded [begin, end]
  // interval, so a label disposed before the yield still names the slice that
  // stalled the loop.
  let endLag: (() => void) | null = null;
  function lagBegin(): void {
    if (endLag === null) endLag = beginLagLabel(`attach subagent watcher · task ${taskId}`, lagContext());
  }
  function lagEnd(): void {
    const end = endLag;
    endLag = null;
    end?.();
  }
  /** Await `p` outside the lag label (an `await` on the worker or the database
   *  is not main-thread work), restoring it after when a slice is active. Never
   *  leave the result unawaited: the label would come back at a moment when
   *  this watcher is doing nothing. */
  async function idle<T>(p: Promise<T>): Promise<T> {
    const wasActive = endLag !== null;
    lagEnd();
    try {
      return await p;
    } finally {
      if (wasActive && !detached) lagBegin();
    }
  }
  /** True from the start of a work slice to its end, its waits included. */
  let inSlice = false;
  /** Run `fn` under the lag label although the slice around it is waiting
   *  (`idle`): the live sends right after an insert are this watcher's work. */
  function underLagLabel(fn: () => void): void {
    if (!inSlice) return fn();
    lagBegin();
    try { fn(); } finally { lagEnd(); }
  }
  /** Over-long transcript lines skipped by `dispatchTailedLines`. */
  let tooLargeSkipped = 0;

  /** Step `job` in `JOB_SLICE_MS` slices, yielding to the loop between them,
   *  until it finishes or the watcher is detached. The lag label is held per
   *  slice only (see above). */
  async function runJob(job: CoopJob): Promise<void> {
    await resolveLagRun();
    while (!detached) {
      let done: boolean;
      inSlice = true;
      lagBegin();
      try {
        done = await job.step(performance.now() + jobSliceMs);
      } finally {
        inSlice = false;
        lagEnd();
      }
      if (done) return;
      await yieldToLoop();
    }
  }

  /** Production driver: seed → `ready` → `FAST_POLL_MS` beat → first cycle →
   *  `settled` → steady-state ticks. The first slice of the seed runs
   *  synchronously inside attach (the call is made after the handle is
   *  registered), so a small task is fully seeded before attach returns. Never
   *  rejects; always resolves both promises on the way out. */
  async function runProduction(): Promise<void> {
    try {
      await runJob(createSeedJob());
      if (detached) return;
      seedDone = true;
      resolveReady();
      // Give the spawn path a beat to settle before the first (heavy) cycle —
      // the same pause the first tick always had. Cleared by `detach()`.
      await new Promise<void>((resolve) => {
        delayResolve = resolve;
        timer = setTimeout(() => { timer = null; delayResolve = null; resolve(); }, FAST_POLL_MS);
      });
      if (detached) return;
      await withPass(() => runJob(createCycleJob("first", Date.now)), "first");
      if (detached) return;
      firstCycleDone = true;
      resolveSettled();
      scheduleNext(Date.now());
    } catch (e) {
      console.error(`[claude-subagents] cooperative start-up failed for task ${taskId}:`, e);
      // Never leave the watcher un-armed: fall through to steady-state polling.
      if (!detached && !firstCycleDone) {
        seedDone = true;
        firstCycleDone = true;
        scheduleNext(Date.now());
      }
    } finally {
      resolveReady();
      resolveSettled();
    }
  }

  const handle: SubagentWatcherHandle = {
    ready,
    settled,
    detach(): void {
      detached = true;
      if (timer) clearTimeout(timer);
      timer = null;
      lagEnd();
      // Abort a job paused between slices / the pre-first-cycle beat, and
      // release anyone awaiting `ready` / `settled`.
      delayResolve?.();
      delayResolve = null;
      resolveReady();
      resolveSettled();
      // Only remove ourselves if we're still the registered handle — a newer
      // attach for this taskId may already have replaced (and detached) us,
      // and deleting unconditionally would drop that newer entry instead.
      if (watchers.get(taskId) === handle) watchers.delete(taskId);
      // NB: intentionally does NOT touch the agent's process. Tearing down the watcher must
      // never stop the agent.
    },
    async pump(now?: number): Promise<void> {
      if (detached) return;
      const t = now ?? Date.now();
      if (opts.manual) {
        // Tests: the seed is awaited here; the first pump IS the old first
        // cycle (drained in one step, same phases, same order).
        await seedPromise;
        if (detached) return;
        if (!firstCycleDone) {
          await withPass(() => createCycleJob("first", () => t).step(Infinity).then(() => undefined), "first");
          firstCycleDone = true;
          resolveSettled();
          return;
        }
      }
      // Production: `cycle` itself is a no-op while the seed / first cycle is
      // pending (see the handle's `pump` doc). It queues behind a pass already
      // running, so the cycle it awaits started after this call.
      await cycle(t);
    },
    syncSettled(id: string, status: SubagentStatus, endedAt: number, source?: "receipt" | "inferred"): void {
      const fs = files.get(id);
      if (fs) {
        fs.status = status;
        fs.endedAt = endedAt;
        // Fix 4 — latch `receiptSettled` for an authoritative settle so
        // `tailFile`'s flip-back narrows to user-line-only resurrection.
        if (source === "receipt") fs.receiptSettled = true;
        return;
      }
      // Workflow containers live in their own map (they back no file), but
      // need the same in-memory sync so the completion scan doesn't re-settle
      // a container on every subsequent replay of the notification line, and
      // so the cadence check above drops back off the fast tier.
      const w = workflows.get(id);
      if (w) {
        w.status = status;
        w.endedAt = endedAt;
        return;
      }
      // Background shells live in their own map too (no file to back them —
      // see `BgShellState`). This is what the LIVE orchestrator dispatch
      // (`setBackgroundTaskSettledHandler` → `settleSubagentById`) flows
      // through, and latching `receiptSettled` here is what keeps
      // `checkBgShellCeiling`'s flip-back from resurrecting a row the
      // harness already said is over — mirrors the `files` branch above.
      // Note this method only runs when `settleSubagent`'s `markSettledById`
      // reported `changed: true` (a real `running` → terminal transition) —
      // the no-op case (row already ceiling-settled) is handled directly by
      // `scanLineForTaskNotification`'s own unconditional latch (review fix
      // R2), since it never reaches here.
      const b = bgShells.get(id);
      if (b) {
        b.status = status;
        b.endedAt = endedAt;
        if (source === "receipt") {
          b.receiptSettled = true;
          // Review fix R2 — clear `settleFloor` alongside the latch so a
          // receipt landing through THIS path also fully retires the
          // ceiling's flip-back state, not just the boolean flag.
          b.settleFloor = null;
        }
        return;
      }
      // Monitors live in their own map too (no file to back them — see
      // `MonitorState`). This is what `applyMonitorNotification`'s terminal
      // branch flows through (via `settleSubagentById`), and — mirroring the
      // `bgShells` branch above — an EXTERNAL settle (boot-reconciliation
      // orphaning, or a test driving `settleSubagentById` directly) also
      // needs the same sync: latching `receiptSettled` on `"receipt"` keeps
      // a stray later event from ever flipping this row back via the
      // `applyMonitorNotification` flip-back gate.
      const mon = monitors.get(id);
      if (!mon) return;
      mon.status = status;
      mon.endedAt = endedAt;
      if (source === "receipt") mon.receiptSettled = true;
    },
    hasMonitor(id: string): boolean {
      return monitors.has(id);
    },
    applyMonitorNotification(id: string, body: string, lineTimestampMs?: number | null): Promise<boolean> {
      return applyMonitorNotification(id, body, lineTimestampMs);
    },
    hasAnyMonitor(): boolean {
      return !seedDone || monitors.size > 0;
    },
    trackedStatus(id: string): SubagentStatus | null {
      return rowInMemory(id)?.().status ?? null;
    },
    runningIds(): string[] {
      return [files, workflows, bgShells, monitors].flatMap((rows) =>
        [...rows].filter(([, row]) => row.status === "running").map(([id]) => id));
    },
    owesRow(id: string): boolean {
      return owedRows.has(id);
    },
    oweRow(id: string): void {
      const shape = rowInMemory(id);
      if (shape) owedRows.set(id, shape);
    },
    rowWrites(id: string): number {
      return rowWriteCount.get(id) ?? 0;
    },
  };
  watchers.set(taskId, handle);
  if (opts.manual) {
    // Tests: the seed runs to completion without yielding (`Infinity`); `ready`
    // resolves when it is done, and the first `pump()` waits for it.
    seedPromise = createSeedJob()
      .step(Infinity)
      .then(() => {
        seedDone = true;
        resolveReady();
      })
      .catch((e: unknown) => {
        console.error(`[claude-subagents] seed failed for task ${taskId}:`, e);
        seedDone = true;
        resolveReady();
      });
  } else {
    void runProduction();
  }
  return handle;
}

/**
 * Settle a single subagent from OUTSIDE the watcher's own idle-detection —
 * the entry point for an externally-detected completion: a parent
 * task-notification naming the finishing agent (`setBackgroundTaskSettledHandler`
 * on the session tailer side), or boot reconciliation finding its session gone.
 * Runs the exact same bookkeeping a naturally-detected completion runs in
 * `checkDone` (DB write → lifecycle emit → in-memory sync → settle hook), so a
 * held task releases identically regardless of which path noticed the
 * completion first. Idempotent via `subagentsDb.markSettledById` — a
 * duplicate/late signal (e.g. this races the watcher's own `checkDone`) is a
 * harmless no-op that returns `false` without emitting a second lifecycle
 * event or firing the settle hook again.
 *
 * `source` (fix 4) — `"receipt"` for a settle driven by an authoritative
 * completion receipt (a `<task-notification>`, live via the session tailer's
 * `setBackgroundTaskSettledHandler` wiring in orchestrator.ts, or restart-safe
 * via `scanLineForTaskNotification`/`tailJournals`'s journal `result` line);
 * `"inferred"` (the default) for everything else — `checkDone`'s end-of-turn
 * idle, `checkStale`'s staleness backstop, a real `tool_result` in
 * `scanLineForToolResult`, and orphaning. See `FileState.receiptSettled`'s doc
 * for what the distinction buys.
 */
export async function settleSubagentById(
  id: string,
  status: "completed" | "orphaned",
  source: "receipt" | "inferred" = "inferred",
): Promise<boolean> {
  return settleSubagent(id, status, 0, source);
}

/**
 * Cascade: a workflow CONTAINER that just settled cannot still have live
 * agents under it, so every still-`running` `workflow_agent` row written into
 * its transcript dir settles with it. Without this, an agent whose transcript
 * lost its terminal end_turn line AND whose journal receipt never landed
 * (harness killed mid-flight, `<status>killed</status>`) would keep
 * `hasRunning` true and hold the card forever, even though the workflow it
 * belonged to is provably over.
 *
 * Runs for every path that settles a container — the watcher's own completion
 * scan, the session tailer's live `<task-notification>` handler, boot reconciliation
 * — because they all funnel through `settleSubagent`. Orphaning is the one
 * exception that needs nothing here: `subagents.orphanRunning` already flips
 * every running row for the task in a single kind-agnostic UPDATE.
 *
 * Matching is by `sourcePath` containment (container dir → agent files inside
 * it) via `isInsideDir`, which normalises both sides and requires a separator
 * boundary — see that helper for why.
 *
 * Each cascaded row gets its own DB write, lifecycle emit and watcher sync,
 * but NOT its own settle-hook fire: the caller fires once, after this returns,
 * so the orchestrator's release predicate runs a single time against a
 * fully-settled workflow instead of N+1 times with siblings still running.
 *
 * Returns `false` when the agents could not be read, so the cascade has to run
 * again (the container's row is then owed, see `saveRow`).
 */
async function cascadeWorkflowAgents(taskId: string, container: Subagent, depth: number): Promise<boolean> {
  if (!container.sourcePath) return true;
  try {
    for (const row of await subagentsDb.listForTask(taskId)) {
      if (row.status !== "running") continue;
      if (row.parentKind !== "workflow_agent") continue;
      if (!isInsideDir(row.sourcePath, container.sourcePath)) continue;
      await settleSubagent(row.id, "completed", depth + 1);
    }
    return true;
  } catch (e) {
    console.error(`[claude-subagents] workflow cascade failed for container ${container.id}:`, e);
    return false;
  }
}

/** Every watcher's write count for row `id` (`SubagentWatcherHandle.rowWrites`). */
function rowWritesOf(id: string): number {
  let n = 0;
  for (const w of watchers.values()) n += w.rowWrites(id);
  return n;
}

/** Settle `id` in the memory of the watcher that holds it as `running`, and
 *  leave the database write to that watcher's passes (`oweRow`), which also
 *  send the frame and fire the hook once it lands. For a settle whose own write
 *  failed, or may have landed without an answer. `false` when no watcher tracks
 *  the row as running: then nobody can finish the settle. */
function handOverSettle(id: string, status: "completed" | "orphaned", source: "receipt" | "inferred"): boolean {
  for (const watcher of watchers.values()) {
    if (watcher.trackedStatus(id) !== "running") continue;
    watcher.syncSettled(id, status, Date.now(), source);
    watcher.oweRow(id);
    return true;
  }
  return false;
}

/** Shared body of `settleSubagentById`, carrying the cascade recursion depth.
 *  Agent rows are never containers, so the cascade is structurally one level
 *  deep — the depth guard is belt-and-braces against a future kind (or a
 *  corrupt row) that could make the graph cyclic.
 *
 *  `depth` also decides who fires the settle hook: only the OUTERMOST call
 *  (depth 0) does, after any cascade beneath it has finished, so a workflow
 *  releasing N agents costs the orchestrator one release check instead of
 *  N + 1 — and every one of those checks sees the final state rather than a
 *  half-settled workflow.
 *
 *  `source` (fix 4) — threaded through to `syncSettled` so it can latch
 *  `FileState.receiptSettled`; the cascade call below deliberately does NOT
 *  propagate the parent container's source and defaults to `"inferred"` for
 *  cascaded agent rows — cascading is itself already an unconditional,
 *  invariant-driven settle (the container guard in `tailFile` independently
 *  blocks a cascaded row from flipping back for as long as its container
 *  stays settled), so it doesn't need the extra receipt latch to be safe. */
async function settleSubagent(
  id: string,
  status: "completed" | "orphaned",
  depth: number,
  source: "receipt" | "inferred" = "inferred",
): Promise<boolean> {
  let result: { changed: boolean; taskId: string | null };
  // A watcher write of this row in flight now, or started before memory is
  // settled below, may land after this settle with the status it replaced.
  const writesBefore = rowWritesOf(id);
  try {
    result = await subagentsDb.markSettledById(id, status);
  } catch (e) {
    console.error(`[claude-subagents] markSettledById failed for subagent ${id}:`, e);
    return handOverSettle(id, status, source);
  }
  if (!result.changed || !result.taskId) {
    // Nothing to settle in the database. A watcher that owes the row a write
    // may still hold it as running: its memory is ahead, so settle it there.
    const owed = [...watchers.values()].some((w) => w.owesRow(id));
    return owed && handOverSettle(id, status, source);
  }
  const taskId = result.taskId;
  const now = Date.now();
  let row: Subagent | null = null;
  try {
    row = await subagentsDb.get(id);
  } catch (e) {
    // Settled, but the row to announce could not be read.
    console.error(`[claude-subagents] reading settled subagent ${id} failed:`, e);
    if (handOverSettle(id, status, source)) return true;
  }
  if (row) {
    try {
      emitLifecycleForRow(row);
    } catch (e) {
      console.error(`[claude-subagents] settle lifecycle emit failed for subagent ${id}:`, e);
    }
  }
  const watcher = watchers.get(taskId);
  watcher?.syncSettled(id, status, row?.endedAt ?? now, source);
  // Then memory, now settled, is written again by the watcher's next pass.
  if (watcher && (writesBefore % 2 === 1 || rowWritesOf(id) !== writesBefore)) watcher.oweRow(id);
  // Cascade BEFORE the hook (and the hook only at depth 0), so the
  // orchestrator's release predicate (`subagents.hasRunning`) runs exactly once
  // per settle event, against a workflow that is settled in full.
  if (row?.parentKind === "workflow" && depth < 1 && !(await cascadeWorkflowAgents(taskId, row, depth))) {
    watchers.get(taskId)?.oweRow(id);
  }
  if (depth === 0) await fireSettle(taskId);
  return true;
}
