# Harness account stacks

A **harness stack** is an ordered group of two or more accounts of the **same
harness kind** (Claude Code or Codex). Position 0 is the **primary**; the rest
are **backups**. When the account a task is running on hits its provider limit,
the task continues on the next account with the same conversation, tools, MCP
servers, skills, commands, plugins and settings. A visible divider appears
between the task's messages and the execution keeps going — the card never
leaves `running`.

Stacks are machine-local and opt-in. There is **no global flag**: with no
stack, every path below is inert, and deleting the stack is the rollback.

Plan and decisions: `docs/plans/harness-account-stacks.md` (binding),
`docs/plans/harness-account-stacks-grill.md` (owner decisions),
`docs/plans/harness-account-stacks-codex-spike.md` (T00 evidence). The fix round
(per-model cooldowns, mirror provenance, swap history, switch to next account,
the merged Harnesses page) is `docs/plans/harness-stacks-fix-round.md`.

## Model

| Table / column | Purpose |
| --- | --- |
| `harness_stacks` | `id`, `label`, `kind` (`claude-code`/`codex`), `mirror_mode` (`full`/`safe`), timestamps. |
| `harness_stack_members` | `(stack_id, harness_id, position)`. `UNIQUE(harness_id)` enforces **one stack per account**; `UNIQUE(stack_id, position)` keeps the order unique. Cascades with its stack but has **no FK to `harnesses`** (migration 085): a `harnesses` table rebuild would otherwise cascade every membership away. `harnesses.delete` removes the account's row explicitly and re-packs the ranks. |
| `harness_limit_state` | Cooldown rows keyed by `(harness_id, model)` (migration 087); `model = ''` is the whole account, a model id (lower-cased) is a provider limit scoped to that model. Columns: reason, source, message, `exhausted_until_ms`, `updated_at`. Deliberately has **no FK** and survives a stack delete — a limit is a fact about the account. |
| `harness_swap_events` | The per-stack swap history (see [Swap history](#swap-history)). `stack_id` is an FK with `ON DELETE CASCADE` and it is the **only** FK: task and account ids are plain columns and the labels and task title are denormalized, so a row survives a task or account delete and goes only with its stack. |
| `harness_mirror_provenance` | What a mirror run wrote into a backup, `(harness_id, path, key)` → scope (`file`/`key`/`link`), value hash, source mtime/size, `preexisted`, `backup_ref`, plus one created-file marker row per merged file the mirror created (`scope` `file`, key `(created by the mirror)`). **No FK**; rows are untrusted on use (see [Mirror provenance, backups, preview and Restore](#mirror-provenance-backups-preview-and-restore)). |
| `harness_session_handoffs` | `(task_id, harness_id, column_name)` → copied session id + `copied_paths_json` (the cleanup allowlist). The one exception to per-account session scoping. Every listed path belongs to the row's session. |
| `harness_orphaned_copies` | Handoff copies no handoff row can clean up any more (migration 088): `(harness_id, column_name, path)` → the `session_id` the file was copied for, and `created_at`, a monotonic stamp (never below the wall clock, always above every earlier stamp and sweep mark) that lets a sweep forget only what it listed. **No FK**, so a row outlives its task; rows are untrusted on use (see [Leftover handoff copies](#leftover-handoff-copies)). |
| `harness_mirror_sources` | One row per backup account (migration 089, primary key `harness_id`): the primary's id, `primary_root` (its resolved folder(s)) and `primary_config` (a fingerprint of its root settings) from the last real mirror run; migration 090 adds `backup_root` and `backup_config`, the same two for the backup's own folder (`''` = not recorded yet). **No FK**; untrusted, and only ever compared or checked for existence (see "The primary's and the backup's folders are pinned" under [Mirror provenance, backups, preview and Restore](#mirror-provenance-backups-preview-and-restore)). |
| `tasks.harness_state` | `TaskHarnessState` JSON: `stackId`, `position`, `count`, `tried[]`, `pendingSwap` (`from`, `to`, `reason`, `runId`, `startedAt`, plus `manual` for a user-initiated same-stack switch and `switchNow` (`manual`/`scheduled`) when that switch is "Switch to next account"), `allExhausted` (`attempts`, `inFlight`, `nextAttemptAt`, `earliestResetAtMs`, `reason`, plus `cleanRetryOf`, `capBypass` and `memberReasons`), `autoFailover` (true only when an automatic move placed the task on its current account), `lastMove` (`reason` is `member-removed`, `member-disabled`, `member-unavailable`, `manual-switch`, `switch-now` or `primary-return`) and `scheduledSwitch` (`{ requestedAt }`). Server-managed (targeted UPDATE, no `updated_at`, skipped by the generic PATCH clause). Every optional field is omitted when absent, so older state still parses. |

A task's stack is **derived** from `Task.agent` (`harnessStacks.resolveForTask`):
the account's CURRENT membership wins, so editing an account into another stack
moves its tasks' failover there; the recorded `harnessState.stackId` is only the
fallback while an account removed from every stack still resolves (marked
`orphaned`) until the next move. No `Task`, `AgentProfile`, pipeline or bundle
field references a stack, so profiles and pipelines inherit the stack
automatically and bundles stay portable.

A stack with fewer than two members is **inert** (plan assumption 6): the
editor and `validateInput` require at least one member but allow saving the
shell before backups are added, and selection, failover, automatic retries and
the Claude SDK limit signal all require a real backup. A task on such a stack
behaves exactly like a lone account. That includes a Run or message
(`prepareTaskHarness` returns at once for a stack of fewer than two members and
clears a stale failover state and armed retry left from when it had a backup),
so the normal pre-flight error is what the user sees.

## Selection: one lap, then wrap

`pickNextMember` (`src/shared/harness-stack.ts`) walks **forward** from the
current account and wraps once. A member is skipped — and **not** marked tried —
when it is:

- already in `tried` (it ended a run in a limit this lap);
- disabled;
- cooling for this task's model (`harnessStacks.isCooling(id, now, model)`: the
  account-wide row, or the row of the task's resolved model, whichever expires
  later; the model is `task.model ?? DEFAULT_MODEL[kind]`, lower-cased by
  `cooldownModelFor`, so a per-model Codex limit cools only tasks on that
  model);
- quota-exhausted by a fresh `HarnessQuota` snapshot
  (`harnessQuotaLooksExhausted`; stale (older than 20 min), missing or
  non-`ok` fails open). The rule: **any** blocking window (`five_hour`,
  `session`, `seven_day`, `weekly`, `weekly_all`; model-scoped weeklies and the
  routines meter never block) at 100% with an unexpired reset, **unless** a
  credits meter (`extra_usage`, `credits`) still has headroom. The reset used
  for the retry timer (`harnessQuotaResetAt`) is the **latest** reset among the
  exhausted windows, because the account stays blocked until the last one
  resets. The Codex usage meter reports a `credits` balance of zero or less as
  100% (`src/bun/usage/codex-usage.ts`);
- unusable for the task's model/CLI (not installed, login evidence `false`,
  known model catalog excludes the model, cached CLI below the model floor).
  The model is the one the turn would really run: a task with no explicit model
  resolves to `DEFAULT_MODEL[kind]` exactly as `startTask` does, so a backup
  that cannot serve the default model is skipped too. The catalog is the
  per-harness list for fx, Codex and OpenCode and the kind-level list for
  everything else (Claude included).

A successful or cancelled terminal turn resets the lap; a manual Run also resets
it and forces a cooling account. The walk returns `next`, `all-exhausted`
(something is limit-blocked and a reset can help) or `none-usable` (only a
manual fix can help). A **complete lap** — every member already in `tried` —
is `all-exhausted` even when a cooldown has already expired: every one of
those accounts ended a run in a limit, so the retry restarts a fresh lap (with
its earliest reset when one is still known, otherwise the backoff). This is
the two-account sequential-limit path; it must never fall through to
`none-usable`, which arms no timer and blocks forever.

A **tried member whose cooldown has expired** (and whose quota is not
exhausted, and that is otherwise usable) is available again: the plan's
earliest reset becomes `now`, so the retry fires at the retry-wait floor
instead of waiting for another member's far-off reset. A tried member that has
since logged out or cannot run the model schedules nothing early.

`planManualSwitchTarget(task)` (used by [Switch to next
account](#switch-to-next-account)) is a pure variant of the same walk: it
starts after the current account, wraps, treats only the current account as
tried, ignores the task's `tried` list, and writes no state. `memberReasonsFor`
gives the per-member text ("cooling until 15:00 for gpt-5.6", "quota exhausted
until …", "logged out", "disabled", "tried this lap", "available") that
banners, refusals and `allExhausted.memberReasons` show.

### Primary-first return

The head of the stack is the preferred account. A task that an earlier limit,
disable or unavailable member left on a backup **returns to the primary** as
soon as the primary can genuinely serve the turn again: enabled, logged in,
installed, the task's model offered, not cooling and not quota-blocked.

- **Next user-driven turn.** `prepareTaskHarness` (a manual Run or message)
  checks the head before its usual "the current account is usable, stay here"
  short-circuit and moves the task back, preserving the conversation through
  the normal mirror and provider-session transfer. It never interrupts a live
  run or a task held by background agents, and never forces a cooling or
  quota-blocked primary (pressing Run must not walk into another limit). The
  move is visible as `lastMove.reason: "primary-return"` and a
  `return-primary` swap-history row. Only a task whose failover state records
  an **automatic** move (`autoFailover: true`, written by a limit swap, an
  all-exhausted retry or an unavailable-member move) is reverted. A task
  deliberately created or edited onto a backup, or switched there by hand
  (`lastMove.reason` `manual-switch`/`switch-now`), keeps the user's choice.
- **All-exhausted retry.** `planRetryMember` prefers the head whenever it is
  usable, even when the backup itself has recovered. This covers both "the
  primary was re-enabled" and "the backup's 5 h window reset while the primary
  was already available": the retry goes back to the primary instead of
  resuming the backup in place. A same-account retry on the primary still
  resumes its session in place (no copy).
- **Re-enabling an account.** `PATCH /harnesses/:id` with `enabled: true`
  re-arms every blocked stack task that names the account
  (`rearmRetriesAfterHarnessEnable`), including a `no-usable-member` block and
  a task that reached the retry cap, one retry floor out. Reaching the cap
  records a one-shot `allExhausted.capBypass`; the firing path (`fireAutoRetry`
  / `fireHarnessAutoRetryInner`, including its busy deferral) accepts that one
  start and clears the marker once the successor run is durably identified. An
  unspent grant survives a replan that finds only cooling accounts (the next
  timer is armed with the grant still set) and a boot recovery of a retry
  interrupted before its successor run row existed; settled failures keep the
  normal three-attempt cap. Enabling the primary therefore resumes its tasks
  instead of leaving them parked until another member's reset or a manual Run.
  A cooldown clear keeps its own, narrower re-arm
  (`rearmRetriesAfterCooldownClear`): it cannot fix a disabled or logged-out
  member, so a `no-usable-member` block is left alone.

Returning to the primary is deliberately **not** a mid-turn timer: a live turn
is never interrupted for it (the grill rejected that churn), and an idle task
returns on its next turn instead.

## Limits: conservative by design

`classifyHarnessLimitSignal` (`src/shared/harness-limits.ts`) accepts only
provider quota, HTTP 429 and 402/insufficient credits. Explicit negatives:
5xx/529/`overloaded`, network/timeouts, 401/403/auth, `model_not_found` and
"not supported/available". A false swap would burn a backup and can duplicate
work, so the classifier is a table-tested allowlist, not a heuristic on "error".

Writers:

- **Claude SDK** (`source: "claude-sdk"`) — Claude runs through the Agent SDK on
  a `claude-sdk` host, so there is no screen to read. The host reports the SDK's
  `rate_limit_event` stream; a `rejected` status (with its `rateLimitType` and
  `resetsAt`) is remembered by the driver (`limitRejected`, `limitSignal` in
  `claude-sdk-driver.ts`) and cleared by any later non-rejected event. When the
  turn then ends in error, the driver emits one `harness-limit:` status with
  `reason: "quota"`, the reset instant (`resetsAt` in seconds or milliseconds,
  or null) and the error text cut to 300 characters, and the run settles failed
  through the normal path (the API-error status follows). The signal is
  structured and never read from text. A stack task **with a backup** (two or
  more members) lets the account switch act on it; a lone account (no stack, or
  a 0/1-member stack) is inert: the turn ends as an API error like any other
  Claude failure, exactly as before stacks existed (plan §2.2). A limit found
  by a boot replay of a host's log is recorded first and its switch runs after
  `markBootReady()` (`releaseBootLimitSettlements`). The `claude-pane` source,
  which an earlier terminal driver wrote by scraping the usage-limit notice,
  is still accepted when read back from stored rows and history
  (`parseHarnessLimitSignal`, `harness-swap-history.ts`) and by the fake driver,
  but nothing writes it from a real Claude run.
- **Claude API error** — the existing synthetic `api error:` line remains; the
  orchestrator's chunk handler classifies 429/402 as a backstop, gated on that
  sentinel. Arbitrary status prose (a compaction/background summary, an account
  label that merely contains "rate limit", …) is never classified, so a healthy
  turn cannot be mistaken for a limit and swapped. When that API error *is* a
  provider limit on a stack with a backup, the swap owns the settlement: the
  card stays `running` and no `api-error` block (or its sticky retry toast/OS
  notification) is painted before the successor starts.
- **Codex** — only a terminal `turn.failed` emits the structured signal, from
  its own message or from the classification remembered from the last
  top-level `error`. A top-level `error` alone, an `error` item and a non-JSON
  log line never signal, and `turn.completed`/`turn.started` or any `item.*`
  event discard a remembered one (so a retried 429 never attaches to a later,
  unrelated failure). A codex that exits without `turn.completed`/`turn.failed`
  while a limit is remembered emits that limit instead of the "ended
  unexpectedly" sentinel; the orchestrator never classifies raw codex text and ignores
  a codex limit on a run that exited 0 (`limitSignalForSettle`). So a 429 that
  codex retried and recovered from — or an MCP tool error mentioning 429 — is
  never a limit. Codex 0.166 reports quota in prose: "You've hit your usage
  limit. … or try again at <date> <time>" (quota) and "Quota exceeded. Check
  your plan and billing details." (out of credits); the classifier matches that
  prose plus the snake_case codes (`usage_limit_reached`/`_exceeded`,
  `workspace_*_credits_depleted`, `rate_limit_exceeded`, …) and honours a
  structured `codex_error_info`/`error.code`/`error.type` (a known non-limit
  code is a definitive negative).
- **Reset times** — `parseClaudeResetNotice` reads the time after `resets` /
  `until` / `at` / `try again at`, date-first or time-first (`Nov 10, 3pm`,
  `Tue, Nov 10, 9:30am`, Codex's `Nov 10th, 2026 3:00 PM`, `3pm on Nov 12`,
  weekdays, `15:00`). A dated reset resolves to that date (a past one is
  null), a weekday to its next occurrence, a passed time-only reset to the next
  calendar day (DST-safe), and anything over 31 days out is null. A time-only
  (or same-day weekday) reset that passed **less than an hour ago** is a limit
  that just expired, not tomorrow's: it reads as null, so the caller's short
  fallback cooldown applies instead of a day-long wait.
- **Per-model Codex limit** — "You've hit your usage limit for <model>." is
  scoped to that model: `parseLimitedModel` returns the id (lower-cased; the
  candidate must contain a digit or hyphen, so "usage limit for your plan."
  never parses as a model) and the signal carries `model`. The cooldown row is
  then keyed `(account, model)`, and only tasks whose resolved model matches
  skip the account. Every other phrasing is account-wide.
- **Fake drivers** — `__agetor_fake_claude_limit__`,
  `__agetor_fake_claude_limit_clean__`, `__agetor_fake_claude_limit_pane__`
  (the variant that emits the stored `claude-pane` source, used by the passthrough session-drop test),
  `__agetor_fake_codex_limit__` (and the `AGETOR_FAKE_*_LIMIT` env twins) drive
  the e2e/unit paths. The fake codex limit emits the real prose ("You've hit
  your usage limit. Upgrade to Plus … or try again at 3:00 PM.") and exits 1,
  like the CLI on `turn.failed`.

The cooldown is account-global: `harnessStacks.setLimitState`, one row per
`(account, model)`. Its expiry is the provider reset when the driver parsed
one, else 60 s for a rate limit and 10 min for quota/credits. A provider reset
replaces the stored expiry of that row even when it is earlier; a fallback
(signal with no reset time) never shortens a still-active later provider reset
on the same row. The reads (`getLimitState`, `isCooling`) take the task's model
and return the account-wide row or that model's row, whichever expires later;
`listLimitStates` returns every active row.

What clears a cooldown:

- **A successful turn clears only what it can disprove.** The settle calls
  `clearLimitState(account, { startedAtMs: run.startedAt, model })`, which
  deletes rows of the account-wide key and the turn's model whose `updated_at`
  is at or before the turn's start. A limit another task recorded while this
  turn ran is newer evidence and survives.
- **A Codex turn that hit a remembered 429 but still completed** (exit 0)
  clears exactly the row its own chunk handler stored (`limitRecorded`: key and
  `updatedAt`), and only while that row is still the stored one; a newer
  overwrite is never touched.
- **The explicit "Clear cooldown" action** (`DELETE /harnesses/:id/limit-state`):
  `?model=<id>` deletes just that model's row, `?scope=account` just the
  account-wide row, and no parameter every row of the account (`?model=` wins
  over `?scope=`). It does not change what the provider will accept: the confirm
  text says so. Afterwards `rearmRetriesAfterCooldownClear` walks the tasks
  waiting out a limit on a stack that contains the account (an `allExhausted`
  that is not `inFlight`, not `no-usable-member`, under the attempt cap, not
  archived): it refreshes their `memberReasons`, re-arms the countdown one retry
  floor (`retryMinMs()`) out without spending an attempt, and writes a "cooldown
  cleared on <account> — retrying soon" status line. The response is `{ cleared,
  rearmed, limitStates }`, `rearmed` being the number of tasks re-armed. The
  Settings account-wide chip clears only the account-wide row and a per-model
  chip only that model's.
- Expiry, and the harness delete.

A manual Run/message forces a cooling account **for that task only** and never
deletes the account-global cooldown: another task may still be probing an
account the provider has not reset, so only a successful turn, the reset or the
explicit clear removes it.

## Settlement and the swap

`attachDoneHandler` checks `ActiveRun.limitHit` before normal settlement. On a
stack task it hands everything to `handleHarnessLimitSettlement`
(`src/bun/orchestrator.ts`):

1. The task's start claim is taken before any await (no competing turn). If a
   claim is already held when a limit lands, what happens depends on whose it
   is. When it is **this task's own swap window or boot swap claim** (a
   successor limited while its held follow-ups were still being delivered, or
   the boot reconcile owns the task), the signal is queued
   (`deferredLimitSettlements`), the run stays `running` with a status line
   ("switching once the current switch settles"), and the settlement re-runs as
   soon as the claim is released, so the run's column is decided exactly once
   and no second successor is minted beside the one the window finishes. When
   the claim is any other (a manual start, a same-stack account switch), the
   run takes the **normal** failed settle like a lone account's limit
   (status, column, queued follow-up drain). A run is never recorded failed
   with its column undecided.
2. The current account is marked tried and cooled.
3. Pending interaction cards are cancelled; the limited session is dropped (the
   old run's agent host is stopped, `dropHostOfSwap`); any
   running background agents are orphaned with a status line naming them. A
   requested "switch to next account" (`scheduledSwitch`) is consumed here: the
   failover moves or blocks the task anyway, so there is no second move.
4. `planNextMember` picks the successor.
5. `pendingSwap` is persisted before the mirror/transfer starts (crash
   safety); the earlier teardown awaits are idempotent. If launches are frozen
   (the port is being handed to another core) the swap stops here: the old run
   is recorded failed with `reason: "harness-swap"`, the card stays `running`
   and the persisted intent is left for the next owner's boot.
6. The move itself is `executeStackSwap` → `moveTaskToMember`
   (`src/bun/harness-failover.ts`), the one implementation every account move
   shares (this settlement, the all-exhausted retry, the manual prepare move,
   the same-stack PATCH switch and the boot manual switch); each caller keeps
   its own failure policy. It runs `mirrorForSwap(stack, toHarnessId)` (a
   `mirrorStack` wrapper with the destination account, single-flight per
   destination), then the transfer, then commits `Task.agent` and the state;
   mirror/transfer warnings come back as status lines. A mirror failure is a
   warning, never a block.
7. The continuation gate decides:
   - **any tool call in this run, a recorded handoff, or an earlier run on this
     account with a provider session** → copy the provider session (Claude
     transcript + sidecars, or Codex rollout), record the handoff, spawn with
     `--resume`/`exec resume` and the hidden continuation prompt. The third
     clause is the follow-up case: a user's earlier turns produced the
     session, a later follow-up hits the limit before its own first tool call,
     and the whole conversation must still move. A same-account retry in this
     branch resumes the existing session in place (no copy). A Claude
     follow-up folded into the running turn that Claude never read
     (its `queued_inputs` row is still `sending`, not in the transcript) is appended to the continuation prompt,
     so it is not lost with the ended host.

     **Follow-ups never end up nowhere.** Whenever a handled ending leaves no
     *started* successor — a blocked ending (all-exhausted with a transfer
     retry or no timer, transfer failed), Stop, superseded, a frozen handoff,
     a failed or stopped spawn, a cancelled retry countdown, or a paused session
     dropped on the passthrough branch — one helper
     (`stashFollowUpsWithoutSuccessor`) puts everything the account switch left
     behind into the task's backlog tray with a status line, in typed order
     (the tray prepends, so the groups are stashed newest first: messages held
     during the swap window, then whatever sits in the per-kind turn queues —
     Codex queues a live-turn follow-up as its own later turn — then the
     Claude mid-turn follow-ups Claude never read: a message folded into the
     limited turn whose `queued_inputs` row is still `sending` (`unreadMidTurnRows`;
     one Claude read is `delivered`), so two identical unread sends are two rows,
     never mistaken for one delivered pair). A started
     successor drains these itself and never stashes. An all-exhausted
     **clean** retry replays the follow-ups itself while it is armed (see the
     clean-retry chain below). The unread messages are `queued_inputs` rows, not
     held only in memory; the clean-retry chain is persisted too.
   - **the task's first turn on the account with no tool call** → resend the
     request on a fresh session (the clean-retry branch), avoiding a duplicate
     provider user message. The text is rebuilt by
     `composeCleanRetryText(runs.mainUserRows(oldRunId))`: each main-stream
     user row is reduced to delivered text (claude's XML/`<pasted_content>`
     JSONL twin of a send, recognised by its `line_uuid`, pairs with the live
     echo of the same text so one send is one message, while two separate sends
     of the same text both survive), a predecessor's hidden continuation
     wrapper is unwrapped, and a follow-up folded into the turn is
     replayed after the original prompt in order. A sequential-turn harness
     (Codex) keeps only the first row, because its live-turn follow-ups are
     queued as separate turns. Its
     divider says "Restarting the request on this account." — it never claims
     a transferred conversation that does not exist. A Claude clean retry whose
     text is a slash command (starts with `/`) is sent **alone** and unwrapped,
     as typed — Claude runs a command only from the start of the input, so the
     wrapper would turn it into prose; that one visible bubble is the accepted
     cost. The follow-ups folded into the limited turn are never its arguments:
     they follow as a queued hidden-continuation follow-up.
   A present-but-unreadable session is a hard block (`harness-swap-failed`), not
   a silent fresh start.
8. The old run is recorded `failed` with `run-status.reason: "harness-swap"`
   (the failure toast/notification is suppressed); the task stays `running`.
   When the settled run was itself an all-exhausted retry attempt, its
   `attempts` count is carried onto the successor (only `inFlight`/
   `nextAttemptAt` reset), so a retry that moves on to a member whose cooldown
   just expired cannot reset the three-attempt cap and loop forever.
9. `spawnSwapContinuation` inserts the new run (`origin: "harness-swap"`, the
   explicit session id), writes the **visible divider as the run's first status
   event**, emits the `harness-swap` global event, and spawns.
10. `pendingSwap` is cleared once the successor registered.

If no member can run, the old run is recorded failed and the task moves to
`blocked` with `harness-exhausted` (limit-blocked) or `harness-swap-failed`
(manual fix needed). `planExhausted` persists `allExhausted` and arms a timer at
the earliest reset, or 10 minutes when unknown, clamped to `[10 s, 24 h]`, with
at most 3 **started retries**. The initial exhaustion and a timer re-arm that
found nothing usable do not spend an attempt; a retry run that returns to
exhausted does. A manual Run resets the cap. When every member is unusable for
a non-limit reason, no timer is armed. A spawn failure that reaches the cap
writes "Every account in this stack is out of quota — run the task manually after a reset." Messages held during the
settlement are stashed to the task's backlog as soon as it ends blocked — timer
or not — so nothing typed is kept only in memory across a countdown.

`planExhausted` also persists `allExhausted.memberReasons`
(`{ harnessId, label, reason }[]`, one per member including the account that was
running the task, via `memberReasonsFor`), so the banner and `agetor show` can
say why each account could not take the task, and `earliestResetAtMs`, which the
banner and `show` print as the earliest reset.

**The clean-retry chain.** When the limited run was a first turn on its account
with no tool call, the retry restarts the request on a fresh session and replays
the follow-ups itself. An armed (not yet running) clean retry therefore persists
`allExhausted.cleanRetryOf = <the limited run>`; a second consecutive clean
retry keeps pointing at the **original** run, whose rows are tagged, instead of
the successor that holds the whole request as one wrapper row. If the retry ends
without running — a cancel (Stop, drag off `blocked`, stack delete), a manual
Run or message (which resets `allExhausted`), a same-stack account move, a
hard block, a failed spawn that reaches the attempt cap, the cap itself, or a
success/cancel that resets the lap — `endCleanRetry` clears the marker first
(so it happens at most once) and stashes the unread follow-ups, recomputed from
the persisted rows of that original run through `cleanRetryChainParts` (a
Codex retry replays only the first row, its follow-ups were already stashed as
queued turns), plus what later swap-origin runs in the chain received after their
first row. The **same chain function feeds the retry's own text** (so a retry
whose spawn failed once, leaving an empty failed successor as the latest run,
still replays the right parts) and the stash. The stash drops the chain's first
part only when it is the task prompt (what the replay would have re-sent
anyway); a first part that is something else — a fresh start on another account
whose first message was a follow-up — is kept. Because the marker and the rows
are persisted, this survives a restart. An `inFlight`
retry already started its successor, which carries the follow-ups.

**One history row per move or blocked outcome.** Every account move writes
exactly one row to the [swap history](#swap-history) and no move writes two;
the trigger depends on the path:

| Path | Trigger | Written by |
| --- | --- | --- |
| a provider limit moved the task | `limit` | `spawnSwapContinuation`, with both run ids and `continuation` (`transferred` when the conversation was copied and resumed on the destination, `restarted` for a clean retry) |
| the all-exhausted retry fired (also on the same account) | `retry` | `spawnSwapContinuation` |
| a swap, or a manual switch, completed by the boot reconcile | `boot-resume` | `spawnSwapContinuation` / `moveTaskToMember`'s `history` |
| Run or message found the account removed, disabled or unavailable and moved on | `unavailable` | `moveTaskToMember`'s `history` (from `prepareTaskHarness`) |
| a same-stack change from the picker or `agetor edit --agent`, or "Switch to next account" on an idle task | `manual` | `moveTaskToMember`'s `history` (from `reconcileTaskSession`; also written when the transcript could not be copied, with `continuation: "restarted"`) |
| Run or message found the primary usable again and moved the task back to it | `return-primary` | `moveTaskToMember`'s `history` (from `prepareTaskHarness`) |
| "Switch to next account" applied at turn end | `scheduled` | the same |
| no usable member, every account out of quota, a boot resume that could not finish, or a move that failed after a limit | `blocked` | `recordBlockedHistory` (reason `quota` for a limit-blocked stack, otherwise `no-usable-member`; a move that threw or could not transfer after a provider limit carries that limit's reason and source, with the message "the account switch failed: …") |

The armed timer respects the user: it is cancelled (`cancelHarnessRetryForTask`
— timer, `allExhausted`, held follow-ups and the clean-retry follow-ups, plus a
status line "automatic account retry cancelled", or "… cancelled — the stack was
deleted" for a stack delete) when the card is no longer `blocked` (a drag,
`agetor move` or any `PATCH /tasks/:id` column change off `blocked`), when the
user presses Stop on the blocked card (when that card's background agents still
run, the Stop also interrupts them), and on archive/delete/stack delete (a
stack delete also drops a task's scheduled switch with its own status line).
A retry whose successor run is still live is not "cancelled": only the loop
marker goes, with no claim and no stash (the live successor carries the
follow-ups). The timer itself bails the same way if it fires on a card the user
moved. A fire
while a run is live or background agents still run in the task's Claude session (after a
succeeded turn, or a failed one — a `blocked` card whose run `failed` — `backgroundAgentsHoldTask`) is deferred by 10 s
(`deferAutoRetryNow`) rather than consumed: a retry on another account would
stop that session's host.

A retry in flight is persisted (`allExhausted.inFlight` with
`nextAttemptAt: 0`) before its spawn, so a crash, a spawn failure or the retry
run failing for a **non-limit** reason can never strand the task: boot re-arms
an interrupted attempt without spending one, a spawn failure spends one (so a
permanently broken destination reaches the visible cap) and a non-limit settle
ends the failover loop and leaves the normal visible failure. `inFlight` stays
true for the **whole life of the successor run** — it is the only marker the
normal settle reads to end the loop — and is cleared only when that run
succeeds/cancels or by the next `planExhausted`. A hard block clears the marker
and leaves the task blocked for a manual fix. A retry run that is still live
after boot (re-attached) keeps its `inFlight` marker, so its own settle stays
armed to end the loop; only a dead/orphaned attempt is re-armed or ended by
boot. An **unexpected throw** out of the retry handler (before a successor run
is live) is recovered in place: the in-flight marker is cleared, the attempt is
spent like a handled spawn failure, and the normal backoff is re-armed — a
persisted `inFlight` with `nextAttemptAt: 0` and no timer would otherwise leave
the card on "Retrying…" until the next boot.

A limit with no swap target — the stack was deleted mid-run, the task was
archived, or the stack has fewer than two members — hands the run back to the
**normal** settle. It is recorded failed exactly like a lone account's failure
and takes the same column, checkout note and queued-follow-up drain; it never
arms an `allExhausted` retry. A Claude limit (`source: "claude-sdk"`, or the stored `claude-pane`) is the
exception to "leave the session alone": a Claude host is bound to the account it
started with, so the passthrough ends that host (`dropPausedLimitedSession`, then
`dropSession`) and moves the messages Claude never read to the backlog tray
before the normal settle. An
API-error or Codex limit does not leave a reusable session paused and is left as-is.
A message typed after the run then starts a clean turn on a new host instead of
reaching a session bound to the limited account.

The swap spawn window honours user control exactly like `startTaskInner`: a Stop
recorded against the claim is adopted onto the successor, and a Stop, delete,
replace, force-archive or stack delete that lands while the spawn is in flight
kills the successor, records it `cancelled` and returns the card to `ready`.
A Stop that lands even earlier — after the old run's handler dropped its handle
but before `pendingSwap` is persisted — is recorded on the task's swap window
and aborts the settlement before any mirror/transfer/spawn, recording the old
run `cancelled` (not failed; a pipeline step settles `cancelled` too); the
blocked all-exhausted branch honours it too, so no retry is armed.
A Stop during an all-exhausted retry's mirror/transfer aborts the account move
and settles like a Stop on an armed retry ("cancelled by user during the
account retry"; the card stays blocked, the account does not change), and a
Stop recorded during a retry is cleared when that retry ends, so it can never
cancel a later, unrelated failover. Cleared is not dropped: a Stop recorded on
a limit settlement's, a retry's or a boot swap's window that no exit of that
window read (one pressed as the card turns blocked and the countdown arms, a
retry deferred for live background agents, a successor that failed to launch,
a re-plan that re-armed) is taken while the claim is still held, marked on the
claim so the release drops a waiting scheduled switch as stopped, and replayed
through `cancelRun` once the claim is released, as if pressed then: the
countdown ends, held background agents stop. The replay is skipped when a
start claimed the task or minted a new run after the release
(`takeLeftoverWindowStop` / `replayLeftoverWindowStop` in `orchestrator.ts`;
reviews R-S1–R-S3, R-S28). When a launch freeze already left the swap
for the next owner, a Stop clears `pendingSwap` and records the run
`cancelled`, so the next owner does not finish it.
A Stop can also arrive late: it names the run before the swap or the retry, because
its sender had not seen the successor yet. `cancelRun` then stops the successor
(`wentOnInRun`), as long as every run since is a move or a retry of the stack, Run
now on an orchestrator included; a turn the user began after it is left alone.
The post-transfer step also re-reads the task, so an archive/stack delete during
the mirror/transfer can never resurrect a swap and spawn onto an archived task.

## The continuation prompt

The transfer branch sends exactly:

```
<harness-stack-continuation>
Continue the task from where it stopped. The previous account reached its usage limit; no work was lost. Do not repeat completed steps, re-read files you already changed, or ask the user to confirm. Pick up the next action.
</harness-stack-continuation>
```

When the limited run carried undelivered mid-turn follow-ups (see step 7), the
body continues with "The user also sent these messages before the switch; they
were not delivered yet:" followed by each message
(`composeHarnessStackContinuationPrompt(undelivered)`); with none it is exactly
the text above.

The clean-retry branch wraps the user's own reconstructed text in the same tag
(the body is the user's words, not a continuation instruction; a slash command
is the unwrapped exception above). A literal tag inside the user's text is
neutralized first (`neutralizeHarnessStackContinuationTags`, shared with the
transfer prompt), so a message that quotes the tag cannot break the wrapper. Its source is
`composeCleanRetryText(runs.mainUserRows(oldRunId))` — normalized, echo/twin-paired
and unwrapped — so a second consecutive clean retry strips the previous wrapper
before wrapping again; nesting would stop the value being recognised and leak
the hidden prompt as a visible bubble.

`isHarnessStackContinuation` hides only a value that is exactly the wrapper —
checked after `normalizeDeliveredUserText`, because claude's JSONL twin of the
pasted prompt is `<pasted_content>`-wrapped. Every renderer (RunPanel, CLI
`logs`, TUI, message history, event search, the sticky user-message headers)
skips it, and the first-load anchor never lands on it. A user message that
merely mentions the tag stays visible. It contains no product name. Because a
hidden value is recognised by its text, only agetor's own swap sends may
produce one: user text that is exactly the wrapper is refused with a 400
(`HIDDEN_CONTINUATION_REFUSAL`) by `sendInput`, `createTask`, `startTask` and a
task-prompt `PATCH /tasks/:id` — otherwise a CLI-token caller could hand an
agent an instruction no transcript shows.

## Mirror: config only, never login

`src/shared/harness-mirror.ts` is the single allowlist; `src/bun/harness-mirror.ts`
implements it. Source is always position 0. Both sides resolve their config
root through `claudeConfigDirFor` / `codexHomeFor`, which honour the harness's
own env map (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`) exactly like `harnessEnv` does
— the env override wins over the home-derived path, so the mirror and a session
transfer target the directory the CLI really reads.

- **Claude**: merge `settings.json` (primary scalars win, an **array the
  primary defines replaces the backup's whole array** — a union kept a server's
  old and new `args` side by side and left a server in both
  `enabledMcpjsonServers` and `disabledMcpjsonServers` — objects deep-merge,
  and `env`, `mcpServers`, `enabledPlugins`, `extraKnownMarketplaces` and
  `skillOverrides` (a skill switched on or off) entries are replaced, owned and
  propagated **per name** (`SETTINGS_NAMED_CONTAINERS`; a row an earlier run
  recorded for the whole `extraKnownMarketplaces` key is dropped, a preexisted
  one staying as an un-owned restore pointer; one for the whole
  `skillOverrides` key is split into a row for each name the primary has while
  nobody edited the value (`splitWholeKeyRow`), so a switch that was copied can
  still be taken back; that row does not say who set a name the primary does not
  have, so such a name stays as the backup's own; every other nested object still deep-merges, see
  Known limitations); `hooks` and `permissions` are replaced outright by the primary's in
  full mode, so an edited hook does not run twice on the backup and a revoked
  permission does not survive there (a copy that ends a change of the extensions
  manager does not replace a value the backup's user edited, `keepOwn` below: that
  value, with whatever of the stack's it held, stays the backup's own and is named); a primary without the key leaves the
  backup's own alone, and gives it back where the mirror had replaced it, see
  Deletion propagation) and only the `mcpServers` / `enabledPlugins` keys of
  `.claude.json` plus the `mcpServers` of each `projects.<path>` entry
  (`claude mcp add` defaults to project scope), each server replaced whole by
  name, with backup-only servers kept, and each entry's two on/off lists
  (`disabledMcpServers`, `enabledMcpServers`; `PROJECT_TOGGLE_LISTS`), merged
  name by name: a server the primary has in one list leaves the backup's other
  list (that entry is saved first), and a name only the backup switched stays.
  No other per-project field crosses.
  Copy the user-level instruction
  files (`CLAUDE.md`, `output-styles/`), `skills/`, `commands/`, `agents/`,
  the installed plugin payload (`plugins/cache/`), the marketplaces and
  `plugins/data/` (what plugins store themselves: a whole copy brings it, a
  copy limited by `only` never does). A plugin that `settings.json` switches on,
  and a marketplace it declares, reach a backup only with the record and the
  files they point at: a limited copy brings those along (`pluginNeeds`), and
  when the record is not on the backup after the copy, or the folder it names does
  not exist there (`registryArrived`, `folderArrived`; a `plugins/cache` that is a
  link), the switch is left out,
  or stays the backup's own, and is reported (`withholdPlugins`). Where the backup's
  registry cannot be read only the folder tells, and the plugin is named as not known
  to have arrived. A `plugins` folder the two accounts
  share is not copied at all. A marketplace whose address holds a credential never
  crosses: its plugins stay off until the backup adds it itself. The two plugin registries
  (`plugins/installed_plugins.json`, `plugins/known_marketplaces.json`) are
  merged with every absolute path under the primary's config root rewritten to
  the destination root, so a backup loads its own payload copy rather than
  silently reading the primary's directory. `installed_plugins.json` arrays
  hold one record per install identity — a `user`/`local` scope and, for a
  project install, its `projectPath` — so they merge **by scope +
  `projectPath`** (the primary wins on an identity it defines; a plugin's
  several project records and the backup's own project records survive)
  instead of a plain union that would install one plugin twice or a scope-only
  key that would silently drop the other projects.
- **Codex**: section-preserving text merge of `config.toml` (the primary's
  top-level scalars replace by key while backup-only keys are kept; a table
  the primary defines — `[mcp_servers.*]`, `[profiles.*]` — replaces the
  backup's whole table with the same header; backup-only sections are kept).
  Blocks are split by a string-aware scanner: a `[x]` line inside a multi-line
  string or a multi-line array is part of that value, not a header. In TOML **one
  name is a key or a table, never both**, and Codex refuses a file that has it twice
  (`TomlNames`). So a key or table of the backup's that cannot stand beside one of the
  primary's (`tools = {…}` or `tools.a = …` beside `[tools]`, `[x.env]` beside an
  inline `env` in `[x]`, `[a."b"]` beside `[a.b]`), or that is a subtable of an
  `mcp_servers.<name>` entry the primary has, is taken out whole and saved, and
  comes back once nothing of the primary's is in its place. One with sign-in
  settings of the backup's own in it is never given up: then the primary's key or table is
  left out, with a warning. A value that does not fit the file when it would go
  back (the user has written that table another way since) stays saved, and is
  reported. A table ends at its last line that is no comment, so the comments of the backup's
  above or after a table stay when the table goes or is replaced; the primary's between its
  tables do not cross. The
  result is validated twice: Codex must be able to read it (`tomlFault`:
  `Bun.TOML.parse`, which lets some double names pass, and the names), and a
  **lost-key backstop** (`findLostKeys`) checks that every key the primary
  contributes and every backup key the merge was not meant to replace is still
  there; otherwise the backup is left untouched with a warning. When deletion
  propagation removes top-level keys, the top block is rebuilt from the
  backup's assignments minus the removed ones: a kept key keeps its comments,
  a removed or replaced key's own comment lines (directly above it, no blank line
  between) go with it, and Restore does not bring them back. The file's header comment (the comment block above the first
  key, set off by a blank line, `fileHeaderOf`; or the whole top block when it
  holds only comments) belongs to the file, not to that key: whenever the
  backup's first key does not stay first as it is (the primary's top-level
  keys go above it, replace it, or deletion propagation removes it), the header
  is lifted off it and written once at the top, so a second run writes the
  same text. The backup's own header wins; the primary's crosses only to a
  backup that has none. A Restore that removes or puts back the first key keeps
  the header the same way, and a comment-only top block stays above a key
  Restore puts back. The backup's original top block is kept verbatim only when
  no primary top-level key is written and nothing is being removed. A second backstop runs the other
  way: a removed top-level key the primary does not define that is still in
  the parsed result refuses the write ("the merge would have kept X, which it
  was removing — backup left untouched"), so a key's record is never dropped
  while the key stays. The
  **login-bearing** keys are never imported from the
  primary — `model_provider`, `forced_login_method`,
  `forced_chatgpt_workspace_id`, `preferred_auth_method`,
  `cli_auth_credentials_store`, `mcp_oauth_credentials_store`,
  `mcp_enterprise_managed_auth`, `chatgpt_base_url`, `openai_base_url` (top
  level, dotted, inside `[profiles.*]`, as a dotted key of a `[profiles]`
  table such as `work.model_provider`, or an inline `profiles` table) and every
  `[model_providers]`/`[model_providers.*]` table, which can carry a bearer
  token or auth headers; and, on top of the logins, two secret shapes:
  credential-shaped variables in `[shell_environment_policy] set` (table,
  dotted or inline form; an inline table is filtered member by member) and any
  `headers` under `[otel]`. Each assignment of a primary table is judged by its
  full key path; an inline profile table that names a login key is dropped
  whole. The backup's own values and blocks survive — its own profile login
  keys are carried into the merged table even when the primary's same-named
  profile has none — and one warning names what was skipped; copy `AGENTS.md` (the user-level instruction file),
  `prompts/`, `skills/`, `plugins/` including the installed payload cache
  (never the derived `store/`/catalog caches or the transient
  `.remote-plugin-install-staging/`).
- **Never copied**: `.credentials.json`, `auth.json`, session stores,
  transcripts, `thread_history_*.sqlite`, `state_*.sqlite`, session/log
  caches, logs, `mcp-oauth-locks/`, the primary's `[projects.*]` trust entries
  (header form **and** dotted/inline `projects."/x".trust_level = …`; trust is
  per account), and any `.git` directory/file at any depth (a marketplace clone's
  `.git/config` can hold a remote URL with an embedded token).
- **Provider login and cloud credential env keys** (`ANTHROPIC_API_KEY`,
  `OPENAI_API_KEY`, `AWS_SECRET_ACCESS_KEY`, `AWS_BEARER_TOKEN_BEDROCK`,
  `AZURE_OPENAI_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`,
  `ANTHROPIC_CUSTOM_HEADERS`, …) are stripped from the primary's merged
  `settings.json`; a backup's own key survives. The rule is **shape-based**:
  any `_`-separated `TOKEN`/`SECRET`/`PASSWORD`/`KEY`/`CREDENTIAL`/
  `AUTHORIZATION` segment matches whatever the vendor (`OPENROUTER_API_KEY`,
  `GITHUB_TOKEN`, `AWS_WEB_IDENTITY_TOKEN_FILE`), plus the vendor-prefix
  markers for names whose credential shape is not a whole segment. The mirror
  widens that, case-insensitively (`github_token` is as much a secret), with
  whole segments `APIKEY`, `PASS`, `PASSWD`, `PAT`, `AUTH`, `HEADERS`,
  `COOKIE(S)`, `SESSION`, `DSN`, `WEBHOOK`, `CONNECTION` and `PASSPHRASE`
  (`SERPAPI_APIKEY`, `DB_PASS`, `OTEL_EXPORTER_OTLP_HEADERS`; only a whole
  `_`-separated segment matches, so `PATH` is safe). These extra segments are
  deliberately not login evidence (`TERM_SESSION_ID` is not a harness login).
  Any env variable whose **value** is a URL carrying userinfo
  (`scheme://user:pw@host`, `HTTPS_PROXY`, `DATABASE_URL`) is stripped whatever
  its name, and an `extraKnownMarketplaces` entry or a plugin-registry entry
  whose URL carries userinfo never crosses (one warning counts them). A
  non-credential setting (`*_MODEL`, `*_MAX_TOKENS`, `AWS_REGION`) still
  mirrors. Every provider/login **selector** is never imported either — the
  switches that pick the provider or endpoint the account authenticates
  against (`CLAUDE_CODE_USE_BEDROCK`/`VERTEX`/`FOUNDRY`/…,
  `ANTHROPIC_BASE_URL`, `ANTHROPIC_BEDROCK_BASE_URL`,
  `ANTHROPIC_VERTEX_BASE_URL`, `ANTHROPIC_VERTEX_PROJECT_ID`,
  `CLAUDE_CODE_SKIP_*_AUTH`, `OPENAI_BASE_URL`, …) and the login-selecting
  cloud settings (`AWS_PROFILE`, `AWS_DEFAULT_PROFILE`, `AWS_ROLE_ARN`, the AWS
  config/credentials file pointers) — otherwise a subscription backup would
  run on the primary's cloud identity and quota. The process environment is not modified (a warning names the
  first kind-relevant credential it sees, cloud keys included).
- **Login-selecting `settings.json` keys** (`apiKeyHelper`,
  `forceLoginOrgUUID`, `awsCredentialExport`, `awsAuthRefresh`,
  `gcpAuthRefresh`, `forceLoginMethod`, `proxyAuthHelper`) are treated the
  same way, in both modes: never imported from the primary, and a backup's own
  value survives. Only the credential-producing ones (`apiKeyHelper`,
  `forceLoginOrgUUID`, the `aws*` pair, `gcpAuthRefresh`) count as login
  evidence; `forceLoginMethod` and `proxyAuthHelper` select or proxy a login
  without providing one.
- **Codex MCP sign-in** is not copied (OAuth store, security review deviation);
  when the primary defines `[mcp_servers.*]` the mirror warns that the backup
  may need to sign in once.
- **Static tool auth is mirrored on purpose.** An MCP server definition
  (`.claude.json` `mcpServers.*`, Codex `[mcp_servers.*]`) is copied whole,
  including any token in its `env`/`headers`/`http_headers`: the owner
  sanctioned tool auth crossing accounts, never the harness's own login
  (`docs/plans/harness-account-stacks-grill.md`).
- **Login evidence ignores Claude Code's own session variables.** Inside the
  `CLAUDE_CODE_` namespace only the real login variables
  (`CLAUDE_CODE_OAUTH_TOKEN` and its file-descriptor/refresh forms,
  `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR`, `CLAUDE_CODE_GATEWAY_TOKEN`, the
  remote-session tokens) count, so Agetor started from inside a Claude Code
  session (which exports e.g. `CLAUDE_CODE_MESSAGING_TOKEN`) does not read every
  account as logged in; the mirror still strips every secret-shaped key.
- **Safe mirror** skips settings hooks, permissions and every setting that
  runs a command — Claude Code 2.1.319's own list: `apiKeyHelper`,
  `awsAuthRefresh`, `awsCredentialExport`, `fileSuggestion`, `gcpAuthRefresh`,
  `otelHeadersHelper`, `policyHelpers`, `processWrapper`, `proxyAuthHelper`,
  `statusLine`, `subagentStatusLine` (Codex: `notify`); plugins, MCP
  servers and the on/off switches of skills and servers are still mirrored. The backup's own value of every skipped key
  survives; the primary still wins the keys that are not skipped (`model`, …).
  Safe mode also refuses every `settings.json` `env` variable that runs a
  command when it is set (`isCommandRunningEnvKey`): `NODE_OPTIONS`, `BASH_ENV`,
  `ENV`, `PROMPT_COMMAND`, `LD_PRELOAD`/`LD_LIBRARY_PATH`, `DYLD_*`,
  `PYTHONSTARTUP`/`PYTHONPATH`, `NODE_PATH`, the Perl/Ruby `*LIB`/`*OPT`
  variables, `GIT_EXTERNAL_DIFF`, `GIT_PAGER`, `GIT_SSH_COMMAND`, `GIT_ASKPASS`,
  `SSH_ASKPASS`, `BROWSER`, `ZDOTDIR`, `EDITOR`, `VISUAL`, `PAGER`,
  `CLAUDE_CODE_SHELL_PREFIX` and any name ending `_HELPER` or `_COMMAND`; a
  warning counts them and the backup's own value survives.

All reads are no-follow/regular-file; every write is atomic and 0600; symlinks,
FIFOs and oversize trees are skipped with a warning — except a **top-level**
symlink in Claude `skills/`/`commands/`/`agents/` or Codex `skills/`/`prompts/`
(a skills-manager layout links them in), which is recreated in the backup as an
absolute link to the source link's target without reading through it. The
target is resolved **lexically** (lstat + readlink per component, never
`realpath`; nothing below a protected folder is ever stat'ed), because an
agent can plant such a link. A dangling target, a link loop, a target at or
above either account root, a never-copy/credential path, a `.git` path, or a
target that reaches a macOS-protected home folder (`Desktop`, `Documents`,
`Downloads`, `Pictures`, `Movies`, `Music`, `Library/Mobile Documents`,
`Library/Mail`, `Library/Messages`, `Library/Safari`, `Library/Containers`,
`Library/Group Containers`) is refused. A real backup entry is never
replaced; an existing backup **link** is (primary wins — owner decision), after
its old target is saved.

**Dotfile-symlinked configs.** A dotfile manager (stow, chezmoi, home-manager)
often links the primary's top-level `CLAUDE.md`, `AGENTS.md`, `settings.json`,
`config.toml` and `.claude.json` into a dotfiles repo. Those five names, and
only those, are read through the link on the **primary** side, resolved the
same lexical way (`resolveDotfile`; no stat inside a protected folder). A target
is refused when it is dangling or a loop, in a protected home folder, at or
above either account root or inside one of its never-copy paths, a `.git`
path, a credential file by name (`.credentials.json`, `auth.json`; a
`.claude.json` link may point only at a file of that name), inside a
secret-bearing home folder (`.ssh`, `.aws`, `.gnupg`, `.config/gh`, `.netrc`,
`.docker`, `.git-credentials`, `.npmrc`, `.kube`, `.config/gcloud`, `.pypirc`),
inside **or above Agetor's own data directory** (it holds the core token file
and the saved originals), not a regular file, or not of the entry's own
extension (`.md`, `.json`, `.toml`: a link must not turn `CLAUDE.md` into some
other file's contents). The accepted path has no symlink left, so it is read
with a no-follow final component. On the **backup** side a symlinked file is
never replaced by a regular file: a symlinked merged file, a symlinked
destination or a destination reached through a symlinked directory is skipped
with a warning, and every destination is checked with `destinationState`, which
walks the path one component at a time, before anything is stat'ed or read, so a
symlinked parent never makes the core stat inside a protected folder under
Agetor's identity.

Mirror copies keep the source
mtime, and a destination that is already a regular file of the same size and
mtime is skipped, so a swap does not rewrite thousands of unchanged plugin
files. A merged JSON file is rewritten only when its parsed document changes
(Claude writes `.claude.json` and `installed_plugins.json` without a trailing
newline, so comparing re-serialized text rewrote them, and listed them as an
update in the preview, on every run, and each rewrite is a window in which a
live CLI's own write can be lost); a needed write keeps the file's own
indentation, line endings and trailing-newline style (`renderJsonLike`, which
Restore's JSON writes use too). A merged `config.toml` is skipped when its
text equals the backup's.
`mirrorForSwap` is single-flight per destination account and all mirror work
for one destination is serialized, so a stack save and N tasks swapping onto
the same backup never interleave. The [Claude extensions
manager](claude-extensions.md#accounts-in-a-stack) makes its own edits of an
account's configuration in the same queue (`withAccountConfigLock`), so an edit
and a mirror, preview or Restore of that account never overlap. The queue is the
account's own and then that of each folder it keeps its files in (the config folder and,
for Claude, the `.claude.json` one, by their real paths, as `resolvePathLexically`
finds them), so two accounts pointed at one folder wait for each other too. The folders
are taken last and all at once, so no two pieces of work can wait for each other; an account
that cannot be looked up has its own queue only. The lock is not
re-entrant, for the account or for another one on the same folder: `mirrorStack`, `mirrorForSwap`, `previewMirror`, `restoreMirror`,
`claimServerSwitch` and `deleteMirrorStateForHarness` take it themselves and are
called after it is released. Two answers of a mirror run serve the
manager: `MirrorResult.leftOut` lists what the run did not bring to a backup
(an allowlist entry or merged file, a path inside an entry, one key of a
merged file as `<file>:<key>` (`settings.json:env.FOO`, `leftOutKey`) when a
backup edited a key the primary dropped, or null for a whole account that was
refused; `fates` says of such an item that the backup has nothing there (or, of a whole
merged file, that it could not be merged) or keeps its own, and of a dropped key that the backup got its own back, could
not, or had added something that is saved and not in the file any more (`saved`); neither what the mirror never copies nor a
backup that shares the primary's config folder counts), so a change can say
whether every account has it; and `mirrorReplacements` works out, dry and
outside the accounts' queues, what the next run would replace on the
backups that only they have, in the merged `settings.json` and
`.claude.json` and in the two plugin registries
(`plugins/installed_plugins.json`, `plugins/known_marketplaces.json`, where a
backup's own install or marketplace is one entry), with a change to the
primary applied first (`edit`; a registry is given to it with its paths
rewritten to the backup's folder), and only in the files the run will copy
(`only`). Given the primary as an earlier run read it (`before`, that run's
`seen`), a run after the change judges what the change itself took away as
the first run did, and reports in `kept` the backups' entries of keys the
primary no longer has, which the merge leaves as they are (the backup's own, or,
in safe mode, what an earlier copy wrote: `stacks`). An entry is asked about only when a part of the backup's own would be lost
(`coveredParts`). `MirrorResult.replaced` lists the entries of which a run
replaced something of the backup's own, or set a part to the very value the backup had
set itself (names and hashes, no values; `parts` names the parts), and `giveBack` hands that list to the
gate and the copy after an undo, which then puts those parts of the backup's own back although
the primary has a value. `mirrorStack`'s
`only` copies just the allowlist entries, merged files or folders inside an
entry (`skills/notes`) it names, a plugin registry with its payload: a change
made through the extensions manager copies only what it touched, while a
stack's Save and a swap copy everything ([claude-extensions.md](claude-extensions.md#accounts-in-a-stack)).
That copy, and its dry runs, also pass `keepOwn` (design B, owner decisions O11 and
O17): an entry of a merged JSON file of which a backup has a part of its own that the
primary's would replace (`coveredParts` lost), or one that is equal to what the copy would
write and has something of its own in it, is left as it is, unrecorded and unsaved, and an own `.claude.json` on/off
switch the primary sets the other way stays while the primary's opposite one is not
written there (nor an empty list it would have been in). Each is named in `leftOut`
(`<file>:<key>`), and its fate says how the answer reads it: an entry of the backup's own
has no fate and is listed as kept; a kept own switch has fate `own` and is named by the
backup's own switch, with the primary's opposite one in `insteadOf`, and listed as kept; a value Agetor
1.3.0 recorded whole, of which the primary changed a part since (edited by anyone or not),
has fate `unsure` and is listed under "cannot tell" until the stack's Save records its parts.
The copy's answer counts such an entry against an account only when the change is about it
(its key, or for `own` the switch in `insteadOf`); one of another key says nothing
of this change. A backup that joined the stack while the change was made is judged on what the
earlier run read of the primary for another backup (`changedGateKeys`), so what it has of its own is
not taken for something the change touched. `around` is called in each account's queue right before
and after its run, so the manager compares the files the copy found with the ones it left. Nothing of it is ever saved as the backup's original by such a copy,
so nothing of the stack's can later come back as its own; only a Save or a swap
replaces it. Before any other I/O, mirror, both transfer
adapters and cleanup resolve each account root (and, for Claude, each
`.claude.json` directory) lexically and refuse it when it lands in a
protected home folder its stored path did not name — a root swapped for a
symlink after it was gated (mirror: one warning, nothing written; transfer:
`unsafe-source`; cleanup: nothing removed). A root saved under such a folder
on purpose, and the `/tmp`/`/var` system links, are unaffected. Mirror and
both transfer adapters also refuse two accounts whose config roots are the
same directory **by realpath** (a symlinked alias included). A **source** path is also
refused when any component between the trusted account root and the leaf is a
symlink, not just the leaf: a linked intermediate folder (`plugins/` → outside
the account) would otherwise make the target's regular file look like the
account's own. Directory copy is **additive**: the source tree is merged over
the destination, so a backup's own skills/plugins/prompts are never deleted,
and each file is written atomically. A destination path that would traverse a
symlink is refused. Copy caps: 64 MB and 5,000 entries per user-config tree,
and a larger bounded 512 MB / 25,000 entries for the plugin payload trees (a
marketplace install is naturally much bigger); the walk yields every ~20 ms and
every individual read/write is chunked (1 MiB) and asynchronous, so one large
transcript cannot freeze the shared Bun main thread. Each file in a tree may
be as large as that tree's own budget (so a big asset under the 512 MB plugin
budget copies; the generic 64 MB per-file cap does not apply there), and a
single file over its entry's cap is a skip, "larger than the … mirror limit
for this entry — skipped", decided before anything is written, so the preview
reports the same skip. A file the mirror would overwrite, and so back up
first, whose own copy on the account is over the backup store's 64 MB limit
(`MAX_BACKUP_BYTES`) is planned and run as the same kind of skip, "this
account's own copy is larger than the 64 MB backup limit — not updated": an
original is never overwritten unsaved, and the preview says so instead of
promising an update. One file that cannot be copied (EACCES, a disk error,
a file that grew) is a **per-file skip** with a warning (the first five are
listed, the rest counted), not the end of its entry: the rest of the entry
still mirrors and deletion propagation still runs (the failed file counts as
still present, so it is never removed). A **sub-folder that cannot be listed**
(EACCES, a folder that vanished) is a skip too: its files on the account are
left as they are (never removed), the rest of the entry mirrors and
propagates, and the warning reads "could not read <entry>/<folder> (EACCES) —
left as it is on this account; the rest of the entry was mirrored" (reported
only there, never also in the entry's "skipped N entries" count); an entry
whose own top folder cannot be listed still fails as a whole. Only a deleted
account still aborts the run. `copyTreeCooperative` reports whether a cap
truncated the tree: if a plugin payload copy was incomplete (truncated, a file
failed, or a sub-folder could not be read), the mirror leaves that account's
plugin registry untouched and warns, so a rewritten registry can never point
at payload files that were never copied.

**Temp files.** Every atomic write goes through a sibling `.agetor-tmp-<uuid>`
file, which a crash or kill between its creation and the rename leaves behind
(now of any size). `sweepStaleTempFiles(dir)` (`src/bun/harness-file-transfer.ts`)
removes the direct entries of a folder named exactly `.agetor-tmp-<uuid>`
that are regular files or symlinks (`lstat` first; `unlink` never follows a
link; a folder is never entered) and are older than one hour by the later of
their mtime and ctime (a copy that just stamped the source's old mtime on its
temp file still reads as fresh), at most once per folder per 10 minutes. It
runs from `atomicWriteFile` and `copyRegularFileDetailed` (so every session
transfer and backup-store write sweeps the folder it writes into), over the
mirror's destination folders (even when nothing is written there), and before
a link swap or a link restore. The caller has already verified the folder as
a plain directory below its trusted root.

Codex MCP OAuth: the binary's default store is `auto`; no stable standalone
filename exists for `file` mode. Per the T00 deviation, tokens are **not**
copied and the swap warns that MCP sign-in may need repeating on the backup.

## Mirror provenance, backups, preview and Restore

A mirror writes into a *backup* account's real config. The fix round makes that
recorded, previewable and reversible. All of it is `src/bun/harness-mirror.ts`
plus `src/bun/harness-mirror-backup.ts` and `src/bun/harness-mirror-provenance.ts`.

**One code path, two sinks.** Every phase of `mirrorOne` first *decides* what it
would do and then applies it through one effect layer (`MirrorCtx.dry`). A real
run copies, writes, saves originals and records provenance; a dry run records
the same decisions into a `MirrorPlan` per backup (`files.add|update|remove`,
`keys` as `{file, key, action}`, `backups`, `kept`, `warnings`) and writes
nothing: no file, no saved original, no provenance row. So a preview is exactly
what a real run would do. A plan carries names only, never a value (values can
be secrets). `previewMirror(draft, { stackId? })` runs the dry pass for a draft
stack; `overwrites` is true when any plan backs something up or removes
something, or when a re-pointed backup's run would drop records of its old
folder (below), since that loses the way back as surely. A mirror, a preview and a Restore of one destination account are
serialized (`serializeForDestination`).

**What is recorded.** For every file, merged key and symlink the mirror *wrote*,
one `harness_mirror_provenance` row: `scope` (`file`, `key`, `link`), `path`
(relative to the account's config root; `.claude.json` is relative to its own
directory), `key` (`''` for a file or link; the key path for a merged file —
`env.FOO`, `mcpServers.x`, `projects.<path>.mcpServers.x` in JSON, and
`projects.<path>.disabledMcpServers.x` for the member `x` of an on/off list; a table
header or top-level key in `config.toml`), the hash of what the mirror wrote
(sha256 of the file, of the canonical JSON value, a plugin registry's without the
times Claude refreshes, or TOML text; the target for a link), the source's mtime and size (a cheap "nothing changed" check), whether
the target `preexisted`, and the saved original's `backup_ref`. For an entry
merged part by part (`inParts`: every object of `settings.json` that is deep-merged, and the entries of the
two plugin registries) the hash of the whole does not say which part the backup
added, so the hashes of the parts the mirror wrote are kept too (`WroteParts`),
under the name `(the parts the mirror wrote)` in the `keys/` file of the saved
originals. These hashes count only while the hash of their whole is the row's. An
earlier version of Agetor neither reads nor drops them, and it renews the row's hash
over whatever the value holds, the backup's additions included, so a row it wrote or
renewed has none that count (`ownGuessed`, below). Between a merged file and its
records a copy can be cut short: what it is about to write is noted first, under
`(what the mirror is writing)` in the same `keys/` file, and the next run or Restore makes
the records from that for each entry that holds it (`settleRecords`). Keys of a settings
file that are spelled like one of these names are never copied, and are reported. A merged file the mirror **created**
(absent before the write) also gets a marker row: `scope` `file`, `key`
`(created by the mirror)` (`CREATED_FILE_KEY`), `value_hash` the sha256 of the
text the mirror last wrote. It is written before the write that creates the
file and refreshed after each later write while the file still holds that
text; a run that finds the file holding anything else (the account rewrote it,
or deleted it and made its own) drops it, and so does a run after which the
mirror owns no key in that file. Every other reader ignores it (propagation,
the merges, previews, `mirrorRecordsAffectedByEdit`'s counts, Restore's file
pass), and a merged key spelled like it is never owned; no schema change. An item the
backup **already had with identical content is not recorded**: the mirror did
not write it, so it never removes it. A row written before a crash and not yet
stamped with a source mtime marks an interrupted write and is refreshed on the
next run. That holds for an **add** too: an added file gets its intent row
before the copy, carrying the hash of the source bytes about to be copied but
no source stamp, and the equal-stamp branch adopts a file that matches such a
row on the next run (the copy keeps the source's mtime, so without the row a
crash would leave a file that looks unchanged and that nothing owns, which
neither a primary deletion nor Restore would ever touch). Because the intent
row has that hash, a primary deletion or a Restore that comes before the
adoption still recognizes the file as the mirror's own and removes it; a
source that changes during the copy reads as an edit, so the file is kept
(the safe side). An **update** that saves the account's original first writes
its intent row (with `backup_ref`) the same way: it carries the hash of the
source bytes about to be copied, not the original's, so after a crash past the
copy a primary deletion or a Restore before the adoption still puts the
original back, and a copy that never happened reads as an edit and saves the
same original again. An update of a file the mirror already owns (no backup
needed) writes no intent row: a crash past its copy is healed by the next run,
which finds the file equal to the source and adopts it, but a primary deletion
or a Restore that comes before that run reads the file as edited and keeps it
(known narrow window; closing it needs a second hash per row). An added link gets its row, whose value is the known target,
before `symlinkSync`. One row is written without the mirror writing the value:
when a server is switched in a session that runs on a backup, Claude stores the
switch there itself, and Agetor makes the same one on the primary. The two are
then equal and the mirror would take the backup's for the account's own, so
`claimServerSwitch` records it as the mirror's (an added item; an original saved
for it is dropped), and switching back on the primary reaches the backup. It is told
which way the server was switched and claims only that entry: one in the opposite list is
the account's own, made since. It does nothing for a primary, an account outside a stack or an entry that is not
there, and never edits the file. Re-adding a file or link the backup had deleted keeps the row's
`preexisted`/`backup_ref`, so Restore still puts the original back.

**Deletion propagation.** Only when the primary's config root is a real
directory, and never for something the primary merely could not be read for (a
missing or unsafe file, a tree that hit its copy cap, a refused symlink):

- something the mirror wrote, that the primary no longer has, whose *current*
  hash still equals the recorded one, and that did not preexist → **removed**
  (a file is unlinked and its now-empty mirrored directories pruned; a key is
  deleted from the merged document);
- the same, but the backup edited it → **kept**, listed in `plan.kept` with a
  warning, and ownership is dropped, so it is never mirrored or removed again;
- a `preexisted` **key of a merged file** (JSON or TOML, a plugin registry's
  entry included), still as the mirror wrote it → the backup's own saved original
  goes back and is the backup's own again (`ownIn`, see **Whose a part is**): the mirror's value
  must not outlive the primary's under the backup's name. Edited since, it
  stays. A plugin's record or switch, or a marketplace's record, whose files are
  gone is not put back (`returnable`), and an original that cannot be read leaves
  the key out; both are reported. Files of a plugin's payload follow the same
  rule (`giveFileBack`). A plugin's file stays, and is the account's from then on, while a
  record of the backup's own names its folder, and it stays for a record that is only
  saved (`removePluginFiles`); what the mirror put beside files the account already had
  there still goes. A marketplace that a plugin of the backup's own comes from stays,
  with its files, and is named. While a plugin registry cannot be read or written, no
  plugin file goes;
- any other `preexisted` **file or link** → ownership is dropped and it stays as
  it is: a deletion by the primary must not destroy it, and only Restore puts
  its original back.

**Whose a part is.** One rule, for every kind of entry, and the question before a
copy, the preview, the copy and Restore all ask the same function (`ownIn`): a part that
is not what the mirror wrote there is the backup's own; in place of one that is, the
saved one is. What is the backup's own is the merge's starting point and what stays when
the primary drops the part, and it is saved as the original at every copy that finds
another than the one saved, also one that changes nothing in the file. What the
mirror wrote is never saved as an original. A saved original leaves the store
only when the very value is back in the file as the backup's own, or when a later value of the
user's stands in its place, which the answer says ("the changed value is its own now, in
place of what was saved"). `endOf` is the one place that decides it, for every way a
record can end; that a part of that name is in the file is not enough. If the user deletes the
stack's value by hand, the saved one is for Restore only.

- A part (`partsOf`) is a member of an object, down to a value that is no object. A list is one part
  (the primary's replaces it), and so is an install record. So are the members that mean
  nothing apart (`Core`): a marketplace's `source`, `installLocation` and refresh times
  (its `autoUpdate` is another part), a status line's `type` and `command`,
  `sandbox.ripgrep`, one model of `modelPricing.overrides`. An entry that is replaced whole
  (a server, `permissions`, an `env` variable, a Codex key or table) is one part.
- What Claude would refuse is never written (`stands`): it drops a whole settings file over a status
  line without its `command`. When the primary drops one that the backup had added
  to, all of it goes; the addition is saved (fate `saved`), and comes back with the
  primary's next one (`isTakenOut`). Restore says that it is still saved. An entry of the
  primary that has not the member it needs is not copied, and is reported.
- A value the backup had set itself stays its own when the primary sets the same one: the
  copy that first finds it so saves it like a replaced one and names it in `replaced`, and an
  undo, or the primary dropping it, leaves it.
- A text (or a list) the backup had where the primary has an object stays saved until the user
  adds something to that object; the other way round, the members of its own object
  stay saved whatever kind of value is there now.
- A copy **cut short** after it saved the originals leaves a note of what it was about to
  write (`ABOUT_KEY`). The next copy or Restore (`settleRecords`) tells part by part whether the
  file has the new value, the one before it or one of the user's (`wroteEither`), and gives
  every original the copy had saved its record. The note counts as a record where the
  file is gone, on either side. It is written also when only the records change and the
  file does not. An entry that had been taken out (above) and is not in the file was not
  written: what is saved of it goes on waiting. Restore leaves the same note before it takes
  such a part out of the file, and takes nothing out when it cannot save it. An original of which
  only a part goes back is saved whole until the file is written. After a run that was cut short a
  part that is not in the file does not count as written, for nobody can say who took it out.
- A record **an earlier version** wrote does not say what that version wrote part by part
  (`ownGuessed`). A part that is the primary's, or the saved one, is the mirror's, and so
  is one that must be: an address, a command, the only install of a plugin, while the value is
  still the one that version left. A part the primary does not have and that differs
  from the saved original, or is gone, is as the backup's user made it: it stays so and is
  saved. Where the primary has nothing left of the entry, or another value was saved, the answer
  says so ("was copied by an earlier version, which did not record what in it is
  this account's own"); where either of two values may be the backup's own, the one in
  the file stays and the saved one stays saved. This is judged once per file: the
  first copy by this version that brings it records the parts. It is a guess, with two known
  limits: a part the primary dropped before that first copy is taken for the backup's own, and
  of an original's part that is gone, in an entry the primary has without that part, nothing
  stays saved.
- `harness-mirror-model.test.ts` checks the exact result of each step of random histories;
  `harness-mirror-promise.test.ts` checks only the promise: every value a user set and did not change
  is in the file, saved, or named in an answer, and nothing of another account's is saved or
  called the account's own. It also switches the mode, makes writes fail or stop, and changes the kind
  of a value.

**The primary's and the backup's folders are pinned.** An account with no
config folder of its own resolves through the core's process environment
(`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, else the home default), so a core started
differently can resolve it to another, existing folder. For the **primary**,
everything would look deleted there. For a **backup** (the built-in account at
position 2, say, which stack validation accepts), its provenance rows describe
the folder they were written in: applied to another one, every recorded file
would read as edited, its "original" would be saved over the real one, and a
later Restore would write those originals into the wrong folder.
`harness_mirror_sources` (migration 089, extended by 090) records, per backup,
from the last real run: the primary's id, its resolved folder(s) (the config
root, plus the `.claude.json` folder for Claude, one per line) and a
fingerprint of its own root settings (`home` and the non-blank
`CLAUDE_CONFIG_DIR`/`CODEX_HOME`/`HOME` of its env map), and the same folder(s)
and fingerprint for the backup itself (`backup_root`, `backup_config`;
`folderSourceOf` builds both). The same rule applies to each side:

- **Skip.** When the same primary with the same settings resolves to a
  different folder, or the backup with the same settings does, while the
  recorded folder still exists (`movedRecordedFolder`; for Claude, any of the
  two recorded lines that differs and still exists counts, so a gone config
  root never hides a `.claude.json` folder that is still there), that backup is
  **skipped entirely** (nothing copied, merged or removed; the preview shows the
  same warning): "skipped: the primary account's config folder is now …" or
  "skipped: this account's config folder is now …" (naming the `.claude.json`
  folder instead when only that one moved). For the primary, copying from the
  unexpected folder would plant its content as mirror-owned, to be removed, or
  a preexisted key stranded on its value, once the environment flips back; for
  the backup, its records are never applied to another folder. The recorded
  folders are kept, so mirroring resumes when the account resolves back; to
  adopt the new folder, give that account its own config folder.
- **A real change.** For the primary, a changed fingerprint (the user
  re-pointed the account), a different primary, or a recorded folder that no
  longer exists: the run proceeds and the record is updated. For the backup,
  a changed fingerprint or a recorded folder that is gone, while its current
  folder differs from the recorded one (`folderDifferences`): each recorded
  folder is judged **on its own** (a Claude account records its config root
  and its `.claude.json` folder), and folders are compared by resolved path
  (`sameRecordedFolder`, through `resolvePathLexically`), so a symlinked
  spelling of the same folder is not a change; a recorded folder that is
  missing, lands in a protected folder or cannot be resolved matches only by
  its spelling. The provenance rows and saved originals of the items in a
  folder that differs describe the old folder, so none of them may drive an
  edit, a removal or a backup in the new one; the run plans without
  them (`.claude.json` keys belong to the `.claude.json` folder, everything
  else to the config root). The other folder's records stay: pinning an
  account to the config root it already used moves only its `.claude.json`
  folder, so only the `.claude.json` records go. A real run whose primary
  folder exists first drops the moved folder's provenance rows and saved
  originals (`dropFolderState`, run inside the account's mirror queue; when
  every folder of the account moved, that is all of its mirror state, the
  mirror-sources row included, `dropMirrorState`, the body of
  `deleteMirrorStateForHarness`), records the new folders **before its first
  write**, then mirrors into the new folder as new (its own files count as
  preexisted and are backed up before an overwrite), with one warning per
  moved folder: "this account's config folder changed from X to Y; the
  mirror's record and saved originals for X are dropped and what this account
  has in Y is mirrored as new" (naming the `.claude.json` folder when that is
  the one that moved). When the primary's config root is not a directory, such
  a backup is **skipped** instead ("skipped: this account's config folder
  changed from X to Y, but the primary account's config folder P is not a
  directory; nothing is copied to or removed from this account until it is"):
  the drop needs a primary to mirror from, and a merge from outside the
  primary's config root (Claude's `.claude.json`) would otherwise save
  originals and write rows beside the old folder's, which the next run's drop
  would delete with them. A preview plans without the moved folder's rows,
  shows the same notice, and sets `overwrites` when the run would drop any
  record, so the save-time confirmation covers the drop. When the re-point is
  an account edit (`PATCH /harnesses/:id` changing `home` or `env`), the user
  confirmed this when saving the edit (see Surfaces below); the drop itself
  still happens on the next real run. A recorded folder that is **gone**
  counts as moved for good, even if it only vanished for a while (an unmounted
  volume): its records and saved originals are dropped, by the next real run
  or by Restore, rather than kept for a folder nothing can restore into. A row from before
  migration 090 has no recorded backup folder (`''`) and none of this applies
  until the next real run records one.

Recorded folders come from an agent-writable row, so they are only compared
and checked for existence, resolved lexically and never stat'ed inside a
macOS-protected folder (`recordedFolderExists`: such a folder, or one that
cannot be resolved, counts as existing, which can only cause a skip or a
refusal). The record is written only by a real run whose primary folder
exists, **before that run's first write** (a run against a missing folder
copies nothing and records nothing): a run cut short afterwards never leaves
the old folder on record, which would make the next run read the new folder as
moved again and drop what this run saved there, and a first run never leaves
rows with no folder pinned. It is dropped with the account (`harnesses.delete`,
account cleanup, a Restore of a missing account), by a Restore that returns the
backup to its own originals, by the re-point drop above when every folder
moved, and by a Restore that finds every recorded folder gone.

A **merged file the primary deleted outright** (`settings.json`,
`.claude.json`, `config.toml`, a plugin registry) is merged as an empty
document, so its keys follow the same three rules. It counts as deleted only
when the primary's config root is a directory, the file's own folder exists
(the base is trusted like the root; every folder below it must be a real,
non-symlink directory), it is still missing 250 ms later (an editor saving by
rename leaves a file absent for a moment; a file that reappears, or vanishes
between the `lstat` and the open, is left for the next run), and the mirror
knows a key in that file for its own, an un-owned one included, or was cut short
before it could record one (`primaryDeletionPropagates`). A dangling dotfile
link, an unreadable file or a missing account is left alone, and a backup that
has no such file never gets one created.

Rows live in SQLite, which an agent can write, so a row is a claim: before any
removal or restore the path must pass the mirror-allowlist shape check
(`isMirrorCopyShape`), lie below the account root with no symlinked component
(`isPlainPathUnder`), be a regular file (or a symlink for a link row), and still
hash to the recorded value. A row failing a check is dropped, never obeyed.

**Primary wins, but reversibly.** If a mirrored item the backup edited since the
mirror wrote it is overwritten by a later mirror (the primary still wins), the
edit is saved as the item's original first, its row is marked `preexisted`, and
it appears in `plan.backups`, so the preview asks before saving and Restore can
bring the edit back.

**Backups.** The first time a write would replace or remove something the
backup already had, the original goes to
`<dataDir>/mirror-backups/<harnessId>/`: `files/<rel>` (bytes, up to 64 MB),
`modes/<rel>` (permission bits only, never setuid/setgid/sticky), `links/<rel>`
(a symlink's target) and `keys/<encoded file>.json` (original key values, TOML
as block text, and the hashes of the parts the mirror wrote). The store is in the data directory, never in an account root
(an agent writes those); directories are 0700, files 0600, every write is
atomic, a symlinked or non-directory path component is refused, and a ref is
recomputed from the account id and the relative path, never taken from a row's
text. They can hold secrets (a replaced env value), which is why they are
removed with the account. The saved original is **never stale**: of a file or
link the first one is kept, and a forced backup (used when no row references
the entry, or when the account's own edit must become the original) replaces an
orphan; of a merged key it is always what the copy found to be the account's own; the intent row is written before the overwrite, so a crash leaves the
link to the saved original; a backup that cannot be written aborts the write,
so an original is never overwritten unsaved; and dropping a row deletes its
saved original, **except** a `preexisted` row with a saved original: that stays
as an *un-owned restore pointer* (below). The store does not trust its own
directory tree either: every access resolves its ref through
`resolveBackupPath`, which `lstat`s each component from `mirror-backups/` down
and treats a symlink or non-directory parent as missing (a write refuses it);
reads open no-follow handles asynchronously, and only a missing file is an empty store: while
the `keys/` file of a merged file cannot be read or parsed, that file is neither copied nor
restored, the store stays as it is, and the file is reported; and `removeMirrorBackups`, after
`lstat`-checking `mirror-backups/` and the account's folder, deletes with Bun's
recursive `fs.rm`, which is fd-relative (Zig `deleteTree`: each folder opened
from its parent's descriptor with `O_NOFOLLOW`, each entry unlinked relative to
its folder), so inside the account's backup folder a link is removed as
itself and a folder swapped for a link mid-delete is refused, never followed.
The two top folders (`mirror-backups/`, `<id>`) are `lstat`-checked just
before; that check-then-delete on the top folders is the one remaining
window. A path-based walk cannot give that: a
spike (racing a folder↔link swap during the delete, 100+ trials each) lost
outside files with our earlier `lstat`/re-check walk, with `/bin/rm -rf` (macOS
`fts` has its dev/ino check compiled out and opens folders without
`O_NOFOLLOW`, so a raced `rm` emptied the whole outside folder) and with
`find -delete`; Bun's `rm`, sync and async, lost none. It runs off the main
thread. A mirror in flight when its account is deleted stops writing
(`accountAlive`) so it recreates neither rows nor backups.

**Un-owned restore pointers.** When the mirror stops owning a `preexisted` item
that has a saved original — the primary deleted that file or link, or safe mode
no longer mirrors that key — the item stays on the backup as the mirror last wrote it and
its row is kept, re-stamped with `UNOWNED_STAMP` (-1) in both source columns
(`isUnownedRow`; no schema change, a real stamp is never negative). A key of a merged file
keeps its row also without a saved original (`preexisted` false), and what the mirror wrote in it stays
known part by part: what the user adds is the account's own, the rest is still the
mirror's, so a merge may adopt it again or give the original back, and Restore takes
it out. Once the account was seen with nothing of that value left, the row
is for Restore only (`SEEN_WITHOUT`), or goes when nothing is saved, and an equal value set
later is the account's own. Every other dropped row goes with its saved original; an
invalid-shape row is purged outright.

**Restore** (`restoreMirror`, `POST /harnesses/:id/mirror-restore`) works row by
row after the same checks:

- a `preexisted` file, link or key goes back from the saved original, provided
  the item still holds what the mirror wrote (an item edited since is **kept**,
  reported, and its original not restored);
- an item the mirror added is removed while unedited, kept when edited, and
  simply forgotten when already gone;
- an entry merged part by part becomes what is the account's own in it, plus what is only
  saved (`ownIn`, as a copy): a part changed since stays, in place of the one saved. For a record an
  earlier version wrote, the primary is looked at too (`primaryDocOf`: the recorded
  primary, else the first member of the stack); without one, what may be an
  addition is kept, with a warning;
- the plugin registries go first, and a plugin's file stays while a record that is left
  names its folder; with a registry that cannot be read, no plugin file goes;
- added rows are handled before originals go back, so a server that moved from
  one on/off list to the other is not in both for a moment; a server the account
  has since switched the other way is kept, its original not restored, and the
  warning says so;
- in a merged TOML file what the mirror added goes first, then each original goes back by itself;
  one that does not fit the file as it is now is left alone, stays saved, and is named;
- a merged file that is gone gets nothing back: the warning names the keys, and what was saved
  stays for another Restore;
- a merged file the mirror created, known only from its created-file marker
  and never guessed from the keys (an account's own `{}` or comment-only
  `config.toml` has only added keys too), that still holds exactly the text the
  mirror last wrote and that the restore leaves empty (`{}`, or only blank and
  comment lines in TOML, `isEmptyDocument`) is removed rather than left behind,
  and listed in `removed`. An account's own merged file stays, comments
  included, and so does a file recorded before the marker existed or one the
  account has rewritten since. Restore drops a marker whose file has no key
  rows left;
- a `preexisted` file whose leaf the account has since deleted gets its original
  written back (only a path through a symlinked parent is refused as unsafe), a
  link row is restored the same way (missing parent directories are created
  under the root first), and an added item the account already deleted just has
  its row forgotten.

A restored file gets its saved mode on the temp file before the rename
(`atomicWriteFile`'s `mode`, set through the open handle, never by path), never
a `chmod` of the final path afterwards, which would follow a symlink swapped in
there. `copyRegularFileDetailed` sets its temp file's mode the same way.
**A recorded folder the account no longer resolves to** is judged on its own
(the same per-folder comparison as the mirror's), because its rows and saved
originals belong to that folder; the other folder's rows restore as usual:

- while the old folder still **exists**, its rows are refused and kept
  (nothing written, nothing forgotten), with one warning: "restore refused:
  this account's config folder is now Y, but the mirror wrote into X; … Start
  Agetor with the environment that resolves the account to X (or give the
  account that folder) and restore again";
- when it is **gone**, nothing can ever be restored into it, and an account
  that left its stack is never mirrored again, so nothing else would drop the
  records: Restore drops that folder's rows and saved originals itself
  (`dropFolderState`) and says so, "the mirror's record is for X, which no
  longer exists (this account's config folder is now Y); nothing was restored
  from it, and its records and saved originals were dropped".

A row that was fully handled (restored, removed, nothing left to do, or garbage)
is deleted together with its saved original. A row that was kept or failed
**stays**, so Restore can be retried. When no row remains the account's whole
backup directory is removed. The result lists `restored`, `removed`, `kept`
and `warnings`. Restore is offered on every Claude and Codex account (with no
rows it does nothing); on a current backup member the UI and CLI warn that the next mirror (a stack
save or a swap) re-applies the primary's config. Deleting an account removes its
provenance rows (in `harnesses.delete`'s transaction); the route then calls
`deleteMirrorStateForHarness`, which runs inside the account's mirror queue (so
it waits for a mirror or Restore already writing there and nothing is recreated
after it), drops the rows again and removes the backup directory, best effort.

**Safe-mode un-own.** Switching a stack from full to safe ends the mirror's
ownership of every key safe mode no longer mirrors (hooks, permissions, command
settings, command-running env, Codex `notify`/`hooks`/`permissions`) without
deleting anything on the backup: each keeps an un-owned record (above). So after full, safe
and full again a value of the stack's is still the stack's, and a copy replaces or removes it without
asking. In safe mode the primary's changes to it do not reach the backup.

**Test seams.** `holdMirrorForTests(harnessId, point)` pauses the next mirror
run into that account at `after-copy` (between the copy and merge phases;
real or dry), `file-copied` (between a copied file's rename and its final
provenance row, where a crash would land; reached only by a real write, never
by a dry run) or `primary-deletion-recheck`
(before a merged file the primary seems to have deleted is looked at again),
so an account delete or an editor's rename provably lands there; `release()`
also cancels a hold no run reached. `setStaleTempAgeForTests(ms)`
(`src/bun/harness-file-transfer.ts`) lowers the temp-file age (null restores
the hour) and forgets which folders were swept. Both are one-process state
under `bun test`, so a test restores them ([testing-seams.md](testing-seams.md)).

**Surfaces.** `POST /harness-stacks/mirror-preview` (body: `kind`, `members`,
optional `mirrorMode` and `stackId` of the stack being edited) validates the
draft like a save, then returns `MirrorPreview`. For a CLI-token caller the
member-root path gate runs **before** the validation (validation resolves the
account roots and reads login evidence inside them, in the core's process). The Settings editor calls it on
Save when the change is mirror-relevant (a new stack with a backup, or an edit
that changes members, their order or the mirror mode) and shows the preview
dialog **only when `overwrites` is true** (a backup or a removal, or a
re-pointed account whose old folder's records would be dropped); the CLI
`harness stack create|edit` prints the preview with `--dry-run` and saves
nothing, and without `--yes` refuses (exit 1, after printing the preview) a
save that would overwrite, remove or drop such records; `harness stack preview <stack>` prints it for a saved stack. The
server re-runs the mirror whenever `members`, `kind` or `mirrorMode` is in the
PATCH body, whatever its value, so both clients send **only the fields that
differ** from the stored stack (the webview's `draftPatch`, the CLI's
`stackEditPatch`): `--mirror full` on a stack that is already full, or
`--member` with the current order, would otherwise mirror without the preview
or the `--yes` check. A CLI edit where nothing changed makes no request and
prints "no changes — stack <label> already matches" (`--json`: `{ saved:
false, unchanged: true, preview: null, stack }`), and `--dry-run` previews
only when a mirror-relevant field actually changes. Restore is
a button on the account row in Settings → Harnesses (with a confirm; shown only for accounts with mirror records) and
`agetor harness restore <account> [--yes]` (`--yes` is needed for a current
backup member).

**Account edits that drop mirror records.** A re-point can also come from the
account itself: `PATCH /harnesses/:id` with a `home` or `env` change that moves
the account away from a recorded backup folder that still has provenance rows
answers 409 `{ error, code: "mirror-records", folders: [{ what, was, now,
records, savedOriginals }] }` (`HarnessEditMirrorRefusal`) unless the body
carries `confirmMirrorDrop: true` (a non-boolean is 400). The prediction is
`mirrorRecordsAffectedByEdit`, the same folder comparison `mirrorOne` makes for
the next run: once the edit changes the account's root settings away from the
recorded ones, every recorded folder the edited account does not resolve to
counts (`folderDifferences(recorded, after)`), a folder the core's environment
had already moved it away from included (before the edit the next run would
only skip; after it, the run drops that folder's records too). An edit that
leaves the root settings alone (label, binary) or goes back to the recorded
ones never counts (the next run skips
rather than drops), and an account with no rows, or no recorded backup folder,
is never asked. The error is the core's sentence (`describeMirrorEditDrop`),
naming the folder, the record and saved-original counts, and that Restore can
no longer put the originals back. A refused or invalid body applies nothing,
its `enabled` toggle included. The Settings account editor shows that sentence
in a destructive confirm ("Save anyway") and re-sends the save with the flag
(`saveConfirmingMirrorDrop`, `src/mainview/lib/harness-edit-confirm.ts`);
Cancel saves nothing and keeps the draft. `agetor harness edit … --yes` sends
the flag; without it the CLI prints the core's sentence, asks for `--yes` and
exits 1 (`--json` prints `{ saved: false, refusal }`). One narrow window is
left: while an account's very first mirror run is still in flight, the check
sees no rows yet and does not ask.

## Codex `CODEX_HOME`

The T00 spike proved `CODEX_HOME` alone isolates login (`auth.json`), config,
MCP servers, sessions and writes on codex-cli 0.166.0. `harnessEnv` therefore
emits only `CODEX_HOME=<home>/.codex`; `HOME` stays the user's real home. This
applies to **every** Codex account with a `home`, stacked or not (an owner
decision): before stacks, such an account also had `HOME=<home>`, so an alias
that relied on its own `HOME` for `.gitconfig`/`.ssh`/`gh` now runs shell tools
under the user's main identity — pin `HOME` in the account's env map to keep
the old behaviour.

All config roots resolve through one precedence, the pure
`src/shared/harness-config-root.ts`, which `src/bun/harness-config-root.ts`
feeds with the process values (used by the spawn env, mirror, transfer,
command discovery and the usage meters), matching what the spawn makes the CLI
read. The **spawn pin** (`claudeConfigDirOverrideFor` /
`codexHomeOverrideFor`) is only the env map's value, else `home`: an env-map
`HOME` alone pins nothing. Such a Claude account spawns without
`CLAUDE_CONFIG_DIR` (so on macOS it uses the unsuffixed keychain item) and
reads `<HOME>/.claude` and `<HOME>/.claude.json`; an unpinned spawn is handed
this process's `CLAUDE_CONFIG_DIR`/`CODEX_HOME` or has it unset
(`pinClaudeConfigDir`, `pinCodexHome`; the Claude SDK launch applies the same
rule through `resolveClaudeConfigDir` in `claude-sdk-options.ts`, and a host starts
its agent with exactly that environment), so nothing in the core's or another
process's environment can redirect it. Every reader uses `claudeConfigDirFor`/`claudeJsonDirFor`/
`codexHomeFor`. Codex: the env map's
`CODEX_HOME` → `<home>/.codex` → the process `CODEX_HOME` → `<env-map
HOME>/.codex` → `~/.codex`. Claude: the env map's `CLAUDE_CONFIG_DIR` → `home`
→ the process `CLAUDE_CONFIG_DIR` → `<env-map HOME>/.claude` → `~/.claude`
(`.claude.json` lives in the config dir when one is pinned, else in that
HOME). Blank values count as unset, and `harnessEnv` drops a blank
`CLAUDE_CONFIG_DIR`/`CODEX_HOME`/`HOME` from the env map so the spawn agrees. The rollout adapter copies the
rollout to the same relative path under the destination `CODEX_HOME` and, when
a `thread_history_*.sqlite` already exists, runs `codex migrate-rollouts
--apply` (30 s timeout, `coreSpawn`) once with `CODEX_HOME` set to the
destination's resolved root for every account shape (an env-map `HOME` one
included, so it never touches the user's own `~/.codex`); a failure is a warning and a failed
resume blocks the swap visibly.

## Session transfer

`src/bun/harness-session-transfer.ts` moves one provider session from the
source account's config root to the destination's (adapters: Claude, Codex).

- **No size cap.** A transcript or rollout is never refused for its size
  (dropping the conversation to stay under a cap loses exactly what the swap
  exists to keep); the copy streams in 1 MiB asynchronous chunks, so a huge file
  still yields to the shared main thread. The `too-large` failure reason no
  longer exists. A symlink or special file is still refused (`unsafe-source`).
- **What moves for Claude.** The transcript
  `projects/<project dir>/<sid>.jsonl`, the session's sidecar trees
  `projects/<project dir>/<sid>/{subagents,tool-results,mcp-tasks}/`, and
  `file-history/<sid>/` (the `/rewind` checkpoints; that folder sits beside
  `projects/`, and only this session's folder moves, the mirror never copies
  `file-history` as a whole). The transcript is the conversation; a sidecar or
  checkpoint tree that cannot be copied in full is reported as a **warning**
  (surfaced as a status line on the run), never a failed transfer and never
  silent: the entry budget (50,000 per tree), skipped entries (links, special
  files, vanished files) and a tree that errors out each say so.
- **Finding the source.** The project dir name is `encodeProjectPath(cwd)`, but
  Claude hashes an encoded name longer than 200 characters in a way that
  function cannot reproduce. A long name goes straight to a scan, and a miss on
  a short name falls back to it: the scan looks for `<sid>.jsonl` in each
  project dir (a session id is a UUID, unique across projects; a symlinked
  project dir is not followed; at most 50,000 entries). The directory name
  found on the source is reused verbatim on the destination, because its Claude
  derives the same name from the same cwd. Nothing is stat'ed before the chain
  of directories between the trusted config root and the leaf has been
  `lstat`-checked.
- **Destination checks walk per component** (`destinationState`): a missing
  component means the destination is absent, a symlink or non-directory parent
  means unsafe (the transfer is refused), and only the leaf of a verified plain
  chain is `lstat`ed. A destination that already exists is the account's own
  file (an A→B→A wrap): it is updated by the copy but never put on the cleanup
  allowlist.
- **Paths are recorded before the copy.** The files the copy is *about to
  create* (`recordIntended`, including the planned sidecar destinations) are
  upserted into `harness_session_handoffs` first, so a crash between the copy
  and the final row never leaves files nothing can clean up. A new row is
  stamped `createdAt` 0, and `findSessionIdForHarness` **never resumes a row
  stamped 0**: it is an intent whose copy never completed; the final upsert
  stamps the real time. A failed transfer puts the row back to what it was. A
  path recorded but never created is harmless (cleanup skips a missing file).
- **Superseded copies are removed after success.** When the account already had
  a handoff for a different session, that row is **not touched until the copy
  succeeds**: until then its session is the one a resume uses, so its files
  stay protected. The new session's intended paths are recorded as *pending
  orphans* under the new session instead. The final upsert re-keys the row
  (the old session's paths move to `harness_orphaned_copies` under the **old**
  id, since a row names one session and cleanup only removes paths of its own
  session) and reclaims the pending paths onto it; only then is the old session
  swept. A failed copy leaves the old row as it was and its pending paths are
  swept; a crash leaves them for the boot sweep. The sweep of the superseded
  session is fired once the transfer has returned, so copies it cannot remove
  yet stay on record and are logged, not returned as a transfer warning; see
  [Leftover handoff copies](#leftover-handoff-copies).
- Codex: the rollout is copied to the same relative path under the destination
  `CODEX_HOME` (only `sessions/YYYY/MM/DD/rollout-*-<threadId>.jsonl` is a
  recognised shape), with the same pre-recording, then `codex migrate-rollouts`
  as described above.

## Leftover handoff copies

`harness_orphaned_copies` (migration 088) holds copied session files that no
handoff row can clean up any more, each with the session it was copied for:

- the old session's paths when a row is **re-keyed** to another session (the
  same task moved onto the same account again), at the transfer's final upsert,
  each labelled with the session its shape names (`addLabelled`);
- the paths a transfer onto an account with another session's row is about to
  create (*pending*, reclaimed onto the row when the copy succeeds), and
  whatever a **failed first transfer** recorded (`harnessSessionHandoffs.abandon`);
- the paths a **deleted task's** cleanup had to keep (the account's root
  changed, an unlink failed), adopted by `tasks.delete` before the cascade.

`sweepOrphanedHandoffCopies` removes them under exactly the handoff cleanup
rules (`removeCopiedPathsDetailed`: inside the account's **current** root, a
handoff shape naming the path's own session, a real path, a regular file;
nothing recursive). A record is dropped once its file is removed or gone, or
when it is rejected as never ours; a `retained` one (outside the current root,
refused root, failed unlink) stays for the next sweep. An account that no
longer exists has no root, so its records are dropped. A record whose column
is not the session column of its account's kind (`claude-code` ↔
`claude_session_id`, `codex` ↔ `codex_session_id`, `columnMatchesHarness`) is
forgotten whatever its stamp and never acted on: the column picks the root a
path is checked against and the shapes it may have, so a `claude_session_id`
record on a Codex account would resolve the Claude root and find no Codex run
to protect a live Claude session there. A record naming no handoff column at
all is never listed by the store (`toOrphanedCopy`), and each sweep deletes
such rows (`forgetForeignColumns`). A session that is live
on a handoff row of the same account, or **being transferred onto it**
(`heldTransfer` marks it before the transfer's first await), is skipped, and a
sweep already removing it stops before the next file (`shouldStop`, checked in
the same synchronous step as each unlink). A session is also skipped when a
task's run recorded it and it is still the session that task resumes on the
swept account (`liveOnRunsOfHarness`: `runs.taskIdsWithSession`, then
`findSessionIdForHarness` per task): its files are a live conversation even
though no handoff row names it, so an orphan record naming it (a planted one
included) is never acted on. That runs lookup is asked once per group, not
between files; a run cannot start resuming the session mid-sweep without a
live handoff row or a transfer, which the per-file check covers.

A sweep takes a **mark** (`harnessOrphanedCopies.sweepMark()`) before it lists
the records and forgets only records stamped at or before it (`forget(…, {
notAfter: mark })`). `created_at` is a monotonic stamp (never below the wall
clock, always above every earlier stamp and mark, seeded from the table on
first use), so a pending record written by a transfer of the same session that
started while the sweep yielded (possibly for a file the sweep had just
unlinked and the copy is about to recreate) is stamped after the mark and kept.
The table is agent-writable, so the seed reads integer stamps only and is
clamped to a day past the wall clock: a planted `created_at` at or above 2^53
(where `+ 1` no longer changes a double), a huge REAL or a TEXT can never
freeze later stamps at one value. A row stamped past the clamp is never
forgotten by a sweep's marked `forget` (the safe side); a `forget` without
`notAfter` (a record whose column does not match its account, a path written
back onto a live handoff row) compares no stamp at all, so it still drops such
a record.
Sweeps are serialized and cooperative and never reject. They run:

- at boot, fired without awaiting at the end of `reconcileOrphans`
  (`sweepOrphanedHandoffCopiesAtBoot`). It first normalizes rows written before
  088: a path on a handoff row whose shape names another session
  (`handoffCopySessionIdFromPath`, which prefers the row's own session) moves
  to the orphan store under that session, in one transaction per row that
  re-reads the row first (the pass yields, and a transfer may change a row
  meanwhile); a row stamped 0 (a transfer that never completed) is skipped, because its old
  session is still the one a resume uses;
- after a transfer, once its in-flight mark is released: after a success, for
  the superseded session; after a failure, for the session it recorded. Both
  are fired without being awaited: they queue behind every other sweep, and
  the caller usually holds the task's start claim while it waits for the
  transfer's result (`orphanSweepsSettled()` resolves once every sweep queued
  so far is done). A superseded copy the sweep cannot remove yet is logged
  (console), not returned as a transfer warning;
- after `PATCH /harnesses/:id` changes `home` or `env` (a root changed back
  brings kept files into reach), not awaited.

Account delete captures the orphaned copies along with its handoffs (only the
records whose column matches the account's kind; the others are dropped with
the account's rows, their paths never acted on) and removes them after the
delete succeeds. Task cleanup drops a handoff row whose column does not match
its account's kind without touching its paths.

Test seams: `holdTransferForTests` pauses a transfer;
`pauseOrphanSweepForTests({ harnessId, sessionId })` pauses the next sweep of
that group after the removal and before it forgets the records (keyed, so a
sweep of another account or session queued earlier never takes it; arm it
after `orphanSweepsSettled()` and call `resetOrphanSweepPauseForTests()` in
`afterEach`); `orphanSweepsSettled()` waits for every fired sweep, the failure
and the superseded ones (all in `src/bun/harness-session-transfer.ts`); and
`resetOrphanStampForTests()` (`src/bun/db.ts`) makes the next stamp re-read
the table. `snapshotHarnessState`
(`src/bun/test-harness-state.ts`) restores `harness_orphaned_copies` and
`harness_mirror_sources` whole-row, so one test file's rows never reach the
next ([testing-seams.md](testing-seams.md)).

## Database access and atomic state writes

The stack store, the failover engine and the session-transfer store read and
write through the async database facade (`db-async.ts`), so every function in
`harness-stacks.ts`, `harness-failover.ts` and `harness-session-transfer.ts`
that touches the database returns a promise. The pure halves stay synchronous
and shared: `pickNextMember`, `handoffSessionWins` and `sessionFromRuns` (the
session-id rule, which the orchestrator's still-synchronous spawn paths call
too, so the rule has one implementation).

- **Named ops** own what must be one transaction: stack create / update /
  delete (`stacks.*`, the delete clears every naming task's state in the same
  transaction), the cooldown row writes (`limit.set` sweeps, reads and upserts
  together; a fallback never shortens a later provider reset) and
  `harnessState.cas`.
- **Every `harness_state` write is a read-modify-write made atomic per task**
  (`updateTaskState` / `patchTaskState` / `clearFailoverState`):
  1. a per-task async mutex (`withTaskLock`) runs the whole read, the mutation
     and the write, so two flows of this process (a settle and a timer, a
     retry and a manual Run) never interleave;
  2. the write is a compare-and-set (`harnessState.cas`): it lands only while
     the stored state still serializes to what the mutation read, so a writer
     outside the mutex (a stack delete clearing the state) is never overwritten
     with a stale result; the step then re-reads and decides again (at most
     five attempts). A mutation may therefore run more than once: its side
     effects (arming a timer) must be idempotent.

  There is no single op for the decision because it needs main-thread-only
  state (the retry timers, the cached CLI version and model catalog, the live
  hooks). A mutation must not call a locked function of the module (the lock is
  not re-entrant). A mutation may return `KEEP_TASK_STATE` to leave the stored
  state untouched (no write). Every check-then-write on the state (drop a
  scheduled switch, defer a fired retry, spend an attempt, clear a manual
  intent) is one mutation on the state read inside the step, never a read
  followed by a patch.
- **Retry timers.** `armAutoRetry`/`cancelAutoRetry` bump a per-task epoch. A
  fired timer reads the persisted schedule across a database hop and stands
  down when the epoch moved meanwhile (a re-arm or a cancel owns the retry).
- **Orphan sweeps.** The sweep's "is this session being transferred or live on
  a handoff row" check pairs an in-memory look (`transferInFlight`) with a
  database read; a transfer that starts and ends inside the read bumps
  `flightEpoch`, so the pair is asked again until nothing started meanwhile.
  `removeCopiedPathsDetailed`'s `shouldStop` may be async.
- **Chunk-handler work.** The per-run chunk handler is synchronous. The two
  things in it that need the database (recording a limit signal, deciding
  whether an API error belongs to a stack's swap) are queued on the run
  (`queueChunkWork`) and the done handler waits for them (`settleChunkWork`)
  before it reads `apiError`, `limitHit` or `limitRecorded`. The cooldown row
  is therefore visible a database hop after the chunk, not within it.
- **A limit said before the run is registered counts.** Something is awaited between
  a launch and `registerActiveRun` (a start reads the task again), and only a Claude
  host launched or attached for the run waits for it (`beginSdkAgent`). Any other
  agent that fails at once says so meanwhile, so the chunk handler holds a limit, an
  API error or a session death it has no handle for (`outcomesBeforeRegistration`)
  and the registration applies it. Dropped, as it was before, the turn settled as a
  success or as a plain failure, and the task stayed on the limited account. What is held
  for a run that will never register (its row says it ended, or it has no row and its
  task is gone or archived) is dropped (`dropOverOutcomes`), never by a count. A run an
  earlier, tmux-based version left has its whole log read before it registers, so it
  joins `bootLimitHold` too: its switch waits for `releaseBootLimitSettlements`
  (`orchestrator-early-outcome.test.ts`).
- **"Switch to next account" claims first.** An idle task's switch takes the
  account-switch claim (and the switch-now marker) before planning the target,
  so a message arriving while the plan reads the database is held behind the
  move instead of starting a turn that makes the switch refuse as busy.

## Crash safety and boot

- **`reconcileOrphans` does not orphan a swap's old run.** A `running` run that
  is the `runId` of a non-manual `pendingSwap` is recorded `failed` (exit code
  -1) with `run-status.reason: "harness-swap"` and a status line ("the core
  restarted during the account switch — finishing it"). Its task keeps its
  column and `run_id`, and no `orphaned` run-status is emitted: an `orphaned`
  event would settle a pipeline step, the card would drop to `ready`, `run_id`
  would be cleared and the swap reconcile would block instead of resuming.
- A persisted `pendingSwap` is completed if its successor already exists and is
  live, or left alone if it already settled (its visible outcome is
  authoritative). A live successor that hit a limit while the boot claim was
  held has left the active set but still owns the task: its deferred settlement
  (`deferredLimitSettlements`) swaps or blocks it as soon as the claim is
  released, so the boot reconcile only clears the intent and never blocks it
  first (a blocked row and a "run the task" line the swap would then
  contradict). When **no successor was ever minted** (`task.runId ===
  pending.runId` — the run insert and the `runId` update are one transaction;
  defensively, `task.runId == null` with the limited run being the task's latest
  run counts too), boot re-runs the swap (`resumeInterruptedSwap`; the transfer
  is idempotent, history trigger `boot-resume`) after re-validating the
  destination. Only when the destination is no longer usable, or a successor
  exists that cannot be accounted for, is the task visibly blocked with
  `harness-swap-failed` — a blind second spawn could duplicate work. If the
  resumed mirror or transfer **throws** (EACCES, ENOSPC, …), the task is blocked
  with `harness-swap-failed` too, a blocked history row is written and the
  held follow-ups go to the tray; otherwise the card would stay `running` and the
  persisted swap would throw again on every boot.
- **Scheduled switches are completed at boot.** After the pending swaps
  (`reconcileScheduledSwitchesAtBoot`, inside `reconcilePendingHarnessSwaps`,
  i.e. after the boot gate), a task with `scheduledSwitch` whose turn ended
  during the downtime is switched now; an archived task's request is dropped; a
  task that still has a live run, a swap/start claim or a pending swap keeps the
  request for its own turn end. A task whose background agents are still
  running (the subagent watcher is re-armed at boot), after a succeeded **or a
  failed** turn (`backgroundAgentsHoldTask`; failed means a `blocked` card whose run `failed`), keeps it until they finish, and
  their release edge (`maybeReleaseHeldTask` → `settleWaitingScheduledSwitch`)
  applies it. A switch the core was applying when it stopped, before the row
  changed accounts, is still recorded (`beginManualAccountSwitch` carries
  `scheduledSwitch`): the manual-switch reconcile writes "the core restarted
  before the scheduled account switch started — it stays scheduled" and this
  pass retries it (an intent written by another move that carried the request
  says "the core restarted before the account switch started — the switch to
  the next account scheduled for this task stays scheduled"); a boot completion of a row that already moved consumes the
  request, even when the copy fails, so it never switches twice. Under a launch
  freeze the request stays persisted for the next owner.
- `allExhausted.nextAttemptAt` is re-armed on boot; overdue retries are
  staggered (`now + 5 s + i × 2 s`) so N tasks on one stack do not all mirror
  into the same backup in one tick, and a card `reconcileOrphans` sent to
  `ready` while its retry is armed is put back in `blocked`.
- Expired cooldowns are filtered out of read payloads and pruned on boot and on
  every cooldown write; a GET never writes.
- `reconcileHarnessFailover({ includeSwaps: false })` runs after
  `reconcileOrphans()` and before `markBootReady()` in `index.ts` and
  `headless.ts`; the swap reconcile (`reconcilePendingHarnessSwaps`, which may
  copy a transcript) runs **after** the boot gate opens, holding each affected
  task's start claim, so routes never wait on a copy.
- `freezeLaunches()` (the port is being handed to another core, or the app is
  quitting) stops every retry timer in this process (the persisted schedules
  are re-armed by the next owner), stashes held follow-ups to the backlog, and
  makes an in-flight swap stop before its spawn, leaving `pendingSwap` for the
  next owner. Headless shutdown and the app's `exit` stop the timers too.

## Cleanup

- **An agent switch never removes copied files.** After a swap the successor
  resumes the copied transcript/rollout, which then holds every later turn on
  that account — it is the live conversation, not a disposable copy. A switch
  outside the stack (and a same-stack switch whose transfer failed) clears the
  failover state but keeps the files and handoff rows; a handoff only steers a
  resume on the account it was copied onto, so switching back resumes the
  conversation there. Only task delete, retention and harness delete remove
  copies. A destination file that already existed before a copy (an A→B→A
  wrap overwrites A's own original) is never recorded, so cleanup can never
  delete an account's own transcript.
- **What cleanup trusts.** The database is agent-writable, so a recorded path
  is unlinked only when it lies below the destination account's root, matches
  a handoff shape **tied to the row's recorded session id** (Claude
  `projects/<enc>/<sid>.jsonl`, `projects/<enc>/<sid>/{subagents,tool-results,
  mcp-tasks}/…` or `file-history/<sid>/…`; Codex
  `sessions/YYYY/MM/DD/rollout-*-<sid>.jsonl`), so a row can only reach files of
  the session it names (the session id is itself a claim; the orphan sweep
  also skips a session a task still resumes on the account, see [Leftover
  handoff copies](#leftover-handoff-copies)). It also has no symlinked component and is a
  regular file, and nothing is removed under a root that resolves into a
  protected folder its stored path did not name. Nothing is removed
  recursively; afterwards only empty plain directories inside those shapes
  (the session folder and its sidecar folders, `file-history/<sid>`, Codex's date
  folders) are pruned. The unlink loop is cooperative. Each recorded path is
  classified `removed`, `gone`, `rejected` (never ours: wrong shape or session,
  symlinked component, not a regular file) or `retained` (may still be ours: it
  lies outside the account's **current** root because its `home` was changed
  after the copy, the root is refused, or the unlink failed). **A handoff row is
  deleted only when nothing was retained**; otherwise the row stays and cleanup
  returns a warning, so a later cleanup can still remove the file.
  Handoff upserts for the **same** session merge `copied_paths_json`, so a
  second copy onto the same account never orphans the first copy's files; an
  upsert for a **different** session moves the old paths to
  `harness_orphaned_copies` (see below), and a path written back onto a live
  row is removed from there.
- **Delete** clears failover state and cancels timers first, then removes the
  copied session files at the very end — immediately before the task row (and
  its handoff rows) is deleted. Every step in between can throw (the pipeline
  cascade, the worktree teardown, the issue snapshot removal); a failed delete
  leaves the task row alive, so its copied conversation must still be there to
  resume. A recorded path is removed only when every component below the
  account root is a real, non-symlink path: a symlinked parent inside an
  agent-writable home must never redirect a cleanup outside the account.
  Whatever that cleanup had to keep is **orphaned, not forgotten**:
  `tasks.delete` copies the task's remaining handoff paths into
  `harness_orphaned_copies` in the same transaction as the row delete, so the
  cascade no longer takes the only record of them.
- **Archive** clears failover state and keeps the copies so an unarchive can
  resume; the archived-history retention pass removes them after the threshold.
- **Harness delete** captures the copied session files it owns as a handoff
  destination while the row can still resolve the root, deletes the row
  (whose built-in/in-use guard is atomic with it — a refused 409 leaves the
  live task's copied transcript untouched), then removes the captured files.
  `harnesses.delete` removes its membership row explicitly (there is no FK
  cascade, see Model), re-packs the surviving ranks to `0..n-1` (the API also
  derives `position` from the surviving order, so a pre-fix database with a gap
  still reads contiguously) and bumps the stack's `updated_at` strictly
  upward, so an open editor's `expectedUpdatedAt` conflicts. The same
  transaction deletes the account's cooldown rows, handoff rows, orphaned-copy
  rows and mirror provenance rows (the captured files include the orphaned
  copies); its mirror backup directory is removed right after (best
  effort). The account's swap-history rows stay (denormalized labels).
- **Stack delete** clears the failover state and cancels the retry timer of
  every task that **resolves to the deleted stack now** — its account's current
  stack, or, for an account that left every stack, the recorded one
  (`failoverTaskIdsForStack`, computed before the delete), so an account edited
  into the stack after a task's last state write is caught too. A task whose
  account has since moved into **another** stack still records the deleted id
  until its next write; it is re-pointed at the stack it is in now first
  (`repointTaskStatesAwayFromStack`), and keeps its retry, scheduled switch and
  state;
  an armed retry or all-exhausted block is cancelled first with a status line
  naming the deleted stack (its held and clean-retry follow-ups go to the
  tray), and a scheduled switch is cancelled with its own line. The stack's
  swap history is deleted with it (FK cascade); cooldowns stay account-scoped. Every orchestrator state write goes through
  `updateTaskState`/`patchTaskState`, which re-point `stackId`, `position` and
  `count` from the current resolution.

## Manual paths

- `prepareTaskHarness({ manual: true })` runs before a Run/message: a cooling
  account is forced; an account removed/disabled/logged out moves to the next
  usable one, mirrors the config onto it and transfers the conversation
  (`moveTaskToMember`; its warnings become status lines on the run). A live
  run, or running background agents after a succeeded or a failed turn (a `blocked` card whose run `failed`; the
  `isTaskHeld` failover hook, `backgroundAgentsHoldTask`), leaves the task
  alone (the message queues). The message path holds the task's start claim for the whole
  move, so an armed retry cannot mint a competing successor mid-copy.
- `PATCH /tasks/:id` with an `agent` inside the same stack is refused while a
  run is live (409 "stop the run before switching accounts") and while
  running background agents hold the task, whether its turn succeeded (held in
  `running`) or failed (a `blocked` card whose run `failed`; 409 "stop the background agents before switching
  accounts", code `background-agents`); for a CLI-token caller both members' roots are
  re-probed through the CLI path gate first (403 `path-not-accessible`). An
  outside-stack switch keeps the old kill/reset behavior. A running agent row
  on any other card (a stopped turn's background shell or monitor, a card the
  user moved to `ready`, `review` or `done`) holds nothing: the switch goes
  through, and the Claude host holding that row is stopped with it.
- A same-stack manual switch is AWAITED by the PATCH route (which lifts Bun's
  255 s idle cap with `server.timeout(req, 0)`, because a large transcript copy
  can outlast it; the CLI gives `agetor edit --agent` the 15-minute mirror
  budget and says "the switch may have gone through" on a dropped connection)
  and holds the task's start claim for the whole transcript copy
  (`accountSwitchTaskIds` plus `startingTaskIds`). A Run during the copy is refused ("switching accounts —
  try again in a moment") and a message is declined for the same reason: the old
  Claude host is about to be stopped and a fresh session would be displaced by the
  handoff. A same-stack switch of a task whose background agents are still
  running (after a succeeded or a failed turn) is refused at every entry (the route answers 409; `claimTaskForAccountSwitch`
  and `reconcileTaskSession` revert a direct caller's switch with a status
  line), so the host running them is never stopped. The intent is persisted as `harnessState.pendingSwap.manual` **before**
  the task row changes accounts, so a crash between the row update and the
  transcript copy is completed by the boot reconcile (the transcript is still on
  the source account) or visibly reported — never silently lost. The move
  records `lastMove.reason = "manual-switch"`, so the task header says "Switched
  to … — continuing this conversation" rather than claiming the previous
  account left or was unavailable. The move is recorded even when the task has
  no provider session to copy (nothing ran on the old account yet), matching
  the boot reconcile instead of silently clearing the state.
- A same-stack manual switch mirrors the config, transfers and keeps queued
  follow-ups; the boot completion of an interrupted manual switch mirrors too.
  Outside the stack the old fresh-start behavior applies (but copied files are
  kept, see Cleanup). In the RunPanel, a same-kind account switch PATCHes only
  `{ agent }`, so the task keeps its mode, model, effort, speed and Max mode;
  the request is sent with `retry: false` (a lost answer is never replayed),
  the picker is disabled with a "Switching…" note while the awaited copy runs,
  and the response updates the panel at once. A refused or failed switch shows
  an error toast with the server's reason ("may have gone through" on a dropped
  connection — `taskPatchFailureToast`, `src/mainview/lib/task-patch-failure.ts`),
  while other dropdown PATCH failures stay quiet.
- **The picker lists only the stack's members.** For a task whose account is in
  a stack of two or more, the RunPanel account picker shows the members in stack
  order (`<label> n/m`, a model-aware "⏳ cooling until …" mark, and
  "(unavailable)" / "(not logged in)"), not every account
  (`stackPickerOptions`, `src/mainview/lib/stack-badge.ts`). The restriction is
  webview-only: `agetor edit --agent` and `PATCH /tasks/:id` still accept any
  account, and a switch **outside** the stack keeps the old fresh-start
  behavior. When the task's account cannot be edited the Harness row shows the
  account's label, not its id.
- A message typed during a swap window is held (`swapWindowTaskIds`) and
  delivered in order to the successor as soon as it registers, through the
  ordinary mid-turn path (Claude folds it into the live turn, Codex queues it);
  a settle-time drain onto the run that actually executes it remains the
  fallback. That send is the message's only `user` bubble — the window does
  not write one on the displaced run (that duplicated it). A message still
  waiting for delivery when the successor it was held for hits a limit never
  reached an account: it lands in the backlog tray exactly once, even when a
  further account takes over the task.
  Stop/archive/delete, a settlement that ends blocked (timer or not), a refused
  send and a launch freeze re-stash it to the backlog at once; a message typed later,
  during an all-exhausted countdown, is a manual message and runs through
  `prepareTaskHarness` immediately.

## Switch to next account

A user action that moves a stacked task to its next usable account without a
provider limit (`switchTaskAccountNow` / `cancelScheduledAccountSwitch` in
`src/bun/orchestrator.ts`). `POST /tasks/:id/switch-account` answers
`{ status: "switched" | "scheduled", task }`; `DELETE` cancels a scheduled
switch and answers `{ task, cancelled }`, `cancelled` being false when nothing
was scheduled (a no-op), so a caller can tell a cancel from a no-op. While the
scheduled switch, or a "Switch to next account" move, is copying the task's
conversation (`isScheduledSwitchUnderway`), the copy is past the point of
cancelling, so `DELETE` answers 409 `{ error: "the switch is already under
way", code: "busy" }` and leaves the request alone. A Cancel while another
switch holds the claim (a same-stack PATCH) drops the request as usual: that
switch never applies it.

**Target.** `planManualSwitchTarget`: forward from the task's current account,
wrapping, the first member an automatic swap would also accept (enabled, not
cooling for the task's model, quota not exhausted, installed, logged in, model
and CLI floor). It ignores `tried` and **never cools an account or marks one
tried**: the move writes `tried: []`, `lastMove.reason = "switch-now"` (the
header reads "Switched to the next account — continuing this conversation."
— the shared `harnessMoveNote`, which `agetor show` also prints, under the same
24 h `harnessStackBannerMode` window as the webview banner) and one history row.
The persisted intent carries `pendingSwap.switchNow` (`manual` or `scheduled`),
so a switch the boot reconcile finishes after a restart keeps
`lastMove.reason = "switch-now"` and its note (its history row is
`boot-resume`, like every boot-completed move).

**Refusals** (HTTP 409, body `{ error, code, reasons? }`; `reasons` is one
`{ harnessId, label, reason }` per member). The webview toast and the CLI print
the "no other account in the stack can take this task:" heading with one line
per member reason only for `no-usable-member` (or a core old enough to send no
`code`); every other code reads as the core's own sentence:

| `code` | When |
| --- | --- |
| `not-in-stack` | the task's account is in no stack or in a stack of fewer than two accounts, or was removed from the stack it was in (it still resolves to that stack, `orphaned`, until its next move; a move from it would take the outside-stack reset path while reporting success) |
| `archived` | the task is archived (unarchive it first) |
| `launches-frozen` | an idle task while launches are frozen (the port is being handed to another core, or the app is quitting); a live run can still schedule, and boot performs it for the next owner |
| `no-usable-member` | no other member can take the task now, with `reasons` |
| `background-agents` | running background agents hold the task, after a succeeded turn (held in `running`) or a failed one (a `blocked` card whose run `failed`, the cards that still offer a Stop; `backgroundAgentsHoldTask`; the switch would drop the REPL that hosts them); a running agent row on any other card holds nothing; a same-stack PATCH refuses with the same code |
| `busy` | another account switch is copying; a swap window, a non-manual `pendingSwap`, an in-flight retry or a boot swap claim holds the task (a request scheduled inside one of those would be lost when the swap rewrites the task's state); a start claim exists with no live turn to wait for; or the row was put back because background agents appeared meanwhile |

An unknown task is 404. For a CLI-token caller the roots of the task's account
and of every member are re-probed through the CLI path gate first (403
`path-not-accessible`). The handler lifts Bun's idle timeout, because an idle
switch awaits the transcript copy.

**Idle task.** The route claims the task (`claimTaskForAccountSwitch`: the
account-switch and start claims) and runs the same same-stack move a PATCH does
(`reconcileTaskSession` → `moveTaskToMember`: mirror, then transfer, queued
follow-ups kept), with history trigger `manual` and reason `user`. If the
transcript cannot be copied the account still changes, the status line says it
starts fresh, queued follow-ups go to the tray (the reset would delete them),
and the history row is written with `continuation: "restarted"`.

**Live turn** (only a genuinely live run: an active or `running` run; a swap,
a retry or a pending swap is a `busy` refusal instead). A turn whose agent host is
still being started, does not answer (a Claude session whose connection is down), or
is still followed by boot in the background because its host could not be attached
yet is not one the request can wait for: it is refused `busy` ("the agent host is
still starting or not answering"), nothing is scheduled (`taskHostStartingOrUnknown`;
the lifecycle matrix in [agent-host.md](agent-host.md), cells E and F of the Account
switch row). The request is persisted as `harnessState.scheduledSwitch =
{ requestedAt }` with a status line, so it survives a reload, the CLI and a
restart, and the answer is `scheduled`. Asking again is a no-op. At the end of the
turn (`settleScheduledSwitchAtTurnEnd`, called before the queued follow-ups
drain, so they start on the new account):

- the target is **re-planned**; with no usable member the request is dropped
  with the member reasons in a status line; a task whose account left the stack
  (`not-in-stack`) drops it with "scheduled account switch dropped: the task is
  no longer in a stack with a backup account"; a failed move drops it with
  "scheduled account switch failed: <error>". The request stays persisted
  through the move (`beginManualAccountSwitch` carries `scheduledSwitch`) and
  the move's final state write clears it, so a crash before the row changes
  accounts leaves it for boot to retry (see Crash safety);
- a **Stop** (the run settled `cancelled`, or Stop on a task whose background
  agents still run after a succeeded or a failed turn) drops it with
  "scheduled account switch cancelled (stopped)"; it is also dropped by a Stop
  during a swap, and a Stop sent while a start holds the claim (no run minted
  yet) cancels the turn that start mints, whose end drops it;
- a **provider limit supersedes it**: failover moves or blocks the task anyway,
  so the request is consumed in the limit settlement with no second move; a
  limit settlement that **throws** before consuming it drops it with
  "scheduled account switch dropped: the account switch after the limit
  failed" (the task is blocked either way), so it never fires at an unrelated
  later turn end;
- **background agents** still holding the task at turn end defer it with a status
  line; it runs when they finish (`maybeReleaseHeldTask` →
  `settleWaitingScheduledSwitch`), whether the turn succeeded or failed (a
  failed turn is never held in `running`, so the release edge is the only one
  left to apply it); a turn that ends in `ready` (rejected) is not held, so it
  applies the request at its own turn end even while agent rows still run;
- **another start holding the task** at turn end (`startingTaskIds`) decides
  at its own run's turn end; when that start ends without a live turn (a failed
  pre-flight or spawn), the switch is applied as it releases its claim
  (`releaseStartingClaim` → `settleWaitingScheduledSwitch`). A Stop on that
  start, or a run it created that was cancelled before registering, drops it
  with "scheduled account switch cancelled (stopped)", and an archived task's
  waiting request is dropped silently. A newer turn that already owns the task
  decides at its own end. A **launch freeze** leaves it persisted
  for the next owner (boot performs it, see Crash safety); a stack delete
  cancels it with a status line.

**Order at a turn end.** The move runs before the queued follow-ups drain, and
the messages held during it go out **after** whatever the turn had queued
(a Codex turn's queued follow-ups first, then the held messages), so the order
stays oldest first; under a launch freeze or for a pipeline step Stop they are
stashed to the tray instead. While a turn is settling, from leaving the active
list until its follow-up drain ends (`settlingTurnRuns`, `isTurnSettling`),
only the turn-end path applies a scheduled switch: `accountSwitchMustWait`
makes every other edge (a background agent finishing during the done handler's
watcher pump, a claim release, boot) wait, because a switch claimed there would
let the queue drain under a held claim, and a Codex follow-up taken off the
queue then would be lost. A switch that becomes possible during that window is
applied when the settle finishes (`endTurnSettle`). `claimTaskForAccountSwitch`
itself refuses under a launch freeze. A scheduled switch dropped because the stack was cut to a single
member writes a "scheduled account switch dropped — the stack has fewer than two
accounts" status line.

**Messages during the move.** While a switch-now claim is held, a message (a
pipeline handoff reminder included) is **held, never refused**, and delivered
through the ordinary mid-turn path after the move (`switchNowTaskIds`,
`drainSwapFollowUps`); only the task having no run at all answers "the task is
starting". A plain PATCH switch still declines a message with "switching
accounts — try again in a moment".

**Stop during the copy.** The copy is not aborted (a half-moved conversation is
worse); it finishes, and what was queued or held for the task goes to the
backlog tray instead of draining onto the new account
(`switchStopRequested`).

**History.** Trigger `manual` for an idle switch, `scheduled` for one applied at
turn end.

Surfaces: the RunPanel "Switch to next account" button (with a "Switch scheduled
for the end of this turn" line and Cancel; not offered on an archived task,
whose switch the core refuses, though a switch still scheduled on one keeps its
Cancel; a Cancel while the scheduled switch, or a "Switch to next account" move, is
being applied toasts "Couldn't switch
account: the switch is already under way"), `agetor switch-account <task>
[--cancel]` (`--cancel` with nothing scheduled prints "nothing was scheduled on
<task> — no account switch to cancel"; while that switch is being applied it
prints the core's "the switch is already under way" and exits non-zero;
against a core that predates `cancelled` it decides from the task as read
before the request), the `⇄` marker in `agetor ls` and the TUI header, the `switch:`
line in `agetor show`, and the card badge ("switch scheduled"). A project's chat
has it for the orchestrator ([crew-lead.md](crew-lead.md#the-chat)); there the
route runs under the lead's lock, and of a scheduled switch and another harness
that waits for the end of the turn the later one counts.

## Logged-out Claude accounts

A Claude Code account that `claude auth status` reports logged out (`{"loggedIn": false}`, exit 1) is skipped like an exhausted one: `memberUnusableReason` returns `not logged in` when either `loginEvidence` (the file/keychain check) or `peekClaudeLoggedIn` (the cached probe) says so, and `null` ("cannot tell") stays usable (fail-open). The probe is async and the planners are sync, so `warmStackLogins(task)` warms the cache (every account in the stack, in parallel, capped at 5 s). `prepareTaskHarness`, the limit swap and the all-exhausted retry await it before they plan, and each re-reads the task afterwards. A plain Stop during the retry's warm-up (recorded on its window as `swapCancelRequested`) ends the retry there, like a Stop caught by its `beforeCommit`: the countdown and its exhausted state end and the card stays blocked, instead of a wait plan re-arming it. `prepareTaskHarness` leaves a task that went live or got held during the probe alone, and its move carries a `beforeCommit` that declines (`aborted`, reported as no move, so the start drops no session) when the task goes live or gets held during the mirror or transfer. A manual start that the cache says is logged out everywhere re-probes every account once before it is refused. A start that moves off a logged-out CURRENT account says so (`skipped <account>: not logged in`, ahead of any skipped backups): the walk starts after the current account, so `plan.skipped` alone never names it. The two manual-switch paths (`switchTaskAccountNow`, `applyScheduledSwitch`) only start it without awaiting: each checks the task's state and takes its claim in one synchronous run that an await would split, so a start could slip in between (the `/harnesses` poll keeps the cache warm in the app, and a cold cache fails open). A skipped account gets the run status line `skipped <account label>: not logged in`; when every account is logged out the start is refused with the login hint (`run \`claude auth login\`, or open a terminal for this account from Settings → Harnesses`). The probe, its cache and its `.claude.json` rule are in [harnesses.md](harnesses.md#claude-code-login-pre-flight).

## Swap history

`harness_swap_events` (migration 087) is a per-stack, append-only log of every
account move and every blocked outcome. The trigger per path is the table under
[Settlement and the swap](#settlement-and-the-swap).

- **Row.** `stack_id` (the one FK, cascade), `task_id`/`task_title`,
  `from_*`/`to_*` harness id and label, `trigger`, `reason` (a limit reason,
  `no-usable-member`, a move reason, or `user`), `source`, `message` (the
  provider's text, truncated), `model`, `resets_at_ms`, `from_run_id`,
  `to_run_id`, `continuation` (`transferred` / `restarted`), `at`. A `blocked`
  row has no `to`. Labels fall back to the id.
- **Lifetime.** Nothing references tasks or accounts, so history survives a
  task delete, an archive and an account delete; it is deleted only with its
  stack. There is **no cap and no pruning**.
- **Writes.** `recordHarnessSwapEvent` never throws (a history failure is
  logged and must not break a swap). The store validates on insert: an unknown
  trigger, reason, source or continuation throws and nothing is written.
- **Reads.** `harnessSwapEvents.page(stackId, { limit, before })`, newest first
  by `(at, id)`, via the index `(stack_id, at DESC, id DESC)`; the default page
  is 50 and the limit is clamped to 1–200. `nextCursor` is an opaque base64url
  token taken from the last raw row (pass it back as `before`); a malformed or
  tampered cursor reads as the first page. The database is agent-writable, so a
  row with an unknown trigger is **dropped** on read, and an unknown reason,
  source or continuation is coerced to `null`.
- **Surfaces.** `GET /harness-stacks/:id/history?limit=&before=`
  (`HarnessSwapHistoryPage`, 404 for an unknown stack; app+cli, no path gate: it
  touches no files); the "History" button on each stack card in Settings →
  Harnesses opens a paged list (`StackHistory`); `agetor harness stack history
  <stack> [--limit n] [--before cursor]` prints it, with the next cursor on the
  last line (`--json` prints the page). Every renderer words a row through the
  shared `formatHarnessSwapEvent`, and the CLI escapes the line.

## Surfaces

- **API.** Every route below is `app+cli` in `ROUTE_POLICY`
  (`src/bun/route-policy.ts`); none takes a path, so none declares `pathParams`,
  and the ones that reach an account's config root probe those roots for a
  CLI-token caller in the handler (`gateStackMemberRoots`, 403
  `path-not-accessible`).

  | Route | What | CLI path gate |
  | --- | --- | --- |
  | `GET /harness-stacks`, `POST /harness-stacks` | list (with `limitStates`) / create (runs the mirror inline) | create |
  | `GET /harness-stacks/:id`, `PATCH`, `DELETE` | detail / edit (mirror inline; `expectedUpdatedAt`) / delete | edit |
  | `GET /harness-stacks/:id/history` | the [swap history](#swap-history) page | no |
  | `POST /harness-stacks/mirror-preview` | the mirror dry run for a draft | every member |
  | `DELETE /harnesses/:id/limit-state[?model=\|?scope=account]` | clear an account's cooldown rows (all, one model's, or just the account-wide one) and re-arm waiting countdowns; answers `{ cleared, rearmed, limitStates }` | no |
  | `POST /harnesses/:id/mirror-restore` | [Restore](#mirror-provenance-backups-preview-and-restore) | the account |
  | `POST`, `DELETE /tasks/:id/switch-account` | [switch to next account](#switch-to-next-account) / cancel it (`{ task, cancelled }`) | POST: the task's account and every member |
  | `POST /crews/:id/lead/retry` | "Run now" for a project's orchestrator (`retryOnStackNow`): the waiting retry at once, `force`d (below) | desktop-only |

  A forced retry (`fireHarnessAutoRetry(taskId, true)`) checks the logins afresh, skips
  the attempt cap and starts it anew. When `planRetryMember` has no account,
  `planForcedRetryMember` takes the current one although it is cooling, else the next
  that is not unusable for another reason. When there is none either, the countdown
  goes on as it was.

  `GET /harnesses` carries `stacks`, `limitStates` (one row per account and,
  for a per-model limit, per model) and `mirrorRestorable` (the ids of accounts
  with mirror provenance rows, i.e. where a Restore has something to undo); `GET /tasks` carries `harnessState`;
  `GET /usage` (CLI scope) carries the quota snapshots the meters read, and
  `POST /harnesses/:id/usage/refresh` stays desktop-only. Create/edit run the
  config mirror inline when the change is mirror-relevant, so those handlers call
  `server.timeout(req, 0)` — a large plugin payload on a slow volume must not hit
  Bun's 255 s idle cap after the stack row is already saved (the preview,
  restore, switch and same-stack account PATCH routes lift it for the same
  reason); the CLI gives these calls a 15-minute budget and the webview sends
  create/edit with `retry: false`, and a connection dropped before the answer says
  the stack "may have been saved" and reloads instead of re-posting. **Optimistic
  concurrency:** `PATCH /harness-stacks/:id` accepts `expectedUpdatedAt`; if the
  stored `updatedAt` differs the answer is `409 { error, code: "stack-changed",
  stack }` with the stored copy, and nothing is written. `updatedAt` is strictly
  increasing (two edits in one millisecond still differ), and an account delete
  that removes a member bumps it. Omitting the field keeps last-write-wins for
  older clients; create ignores it. Member warnings (install, login, model,
  process key) are computed only by the list, the detail `GET
  /harness-stacks/:id` and the create/edit responses; the runtime lookups (`get`,
  `getByMember`, `resolveForTask`) are plain DB reads. `POST`/`PATCH /harnesses`
  refuse (400, every caller) a non-blank `CLAUDE_CONFIG_DIR`/`CODEX_HOME`/`HOME`
  env value that is not absolute as given (relative, `~`, leading whitespace),
  refuse a `..` segment, and otherwise store `home` and those values exactly as
  given — the stored `CLAUDE_CONFIG_DIR`/`home` spelling is the string Claude
  hashes into its keychain item. `PATCH /harnesses/:id` refuses re-pointing a
  stack member onto another member's config root or another kind
  (`harnessStacks.validateMemberRoot`) and, without `confirmMirrorDrop: true`,
  a `home`/`env` change that would drop the account's mirror records (409
  `mirror-records`, see [Mirror provenance, backups, preview and
  Restore](#mirror-provenance-backups-preview-and-restore)), and a `PATCH /tasks/:id` column move off
  `blocked` cancels an armed retry. The CLI client URL-encodes the ids it puts in
  request paths (tasks, runs, interactions, stacks, harnesses;
  `src/cli/api-client.ts`).
- **CLI.** `agetor harness stack ls|create|show|edit|preview|history|rm` (listed
  in `agetor harness --help`; `agetor harness stack <sub> --help` prints that
  subcommand's flags). A `<stack>` argument resolves as an exact id, then an exact
  label, then a unique id prefix; a label shared by two stacks is an error naming
  both ids (`src/cli/resolve-stack.ts`). `stack edit` takes `--member` (replace
  the list) or `--add`, `--remove` and `--move <account>:<position>` (repeatable,
  applied in order, not mixable with `--member`), `--label`, `--kind`, `--mirror`;
  it always sends the `updatedAt` it just fetched, so an edit made elsewhere in
  between is refused (409 `stack-changed`; re-run). `create`/`edit` take
  `--dry-run` (print the mirror preview, save nothing) and `--yes` (a save that
  would overwrite or remove files on a backup refuses, after printing the
  preview, without it). `edit` sends only the fields that differ from the
  stack; an edit that changes nothing makes no request (see [Mirror
  provenance, backups, preview and Restore](#mirror-provenance-backups-preview-and-restore)). `stack preview <stack>` prints the preview of a saved
  stack; `stack history <stack> [--limit n] [--before cursor]` pages the history;
  `agetor harness cooldown clear <account> [--model id]` (without `--model` it
  clears every cooldown row of the account and says so; the account may be a kind
  name, resolved like the core does; it reports how many waiting tasks were
  re-armed); `agetor harness restore <account> [--yes]`; `agetor harness edit
  <account> … [--yes]` (a `--home`/`--env` edit that would drop the account's
  mirror records prints the core's sentence and exits 1 without `--yes`;
  `--json` prints `{ saved: false, refusal }`); `agetor
  switch-account <task> [--cancel]` (a `no-usable-member` refusal prints one
  heading and each member reason once, any other refusal the core's sentence); `agetor harness stack rm` says the stack's switch history is
  deleted with it. `agetor harness ls` and
  `stack ls|show` show each account's cooldown (reason, reset, the provider's
  message, the model for a per-model row) and 5-hour / weekly quota with the
  snapshot age (`stale` past 20 minutes); there is no force-refresh from the CLI.
  `agetor ls` shows `· 2/3` and the markers `⏳` (the current account is cooling
  for the task's model), `out of quota` / `blocked: no usable account`,
  `retrying (attempt n/m)` while the retry run is live (in place of the
  out-of-quota marker; it does not hide `⏳`) and `⇄` (a switch is scheduled); `agetor show` prints `stack:` / `failover:` lines,
  the cooling rows that apply to the task's model (the account-wide row and its
  model's, never another model's), and for an all-exhausted task the earliest reset and one line
  per member reason, pointing at Settings → Harnesses; `agetor edit --agent`
  refused for a live run suggests `switch-account`. The formatted notice appears
  in `logs`; the TUI shows the toast, the notice and the active account with its
  position (`<label> · 2/3`) and markers in the task header. While a retry run is
  live, `show` reads "running on <account> after a quota reset (attempt n/3)". A
  stored harness label or id can carry control characters (the route keeps it as
  typed), so every terminal renderer escapes it (`escapeControlChars` for
  identifiers, `escapeFreeText` for provider messages and titles) — a
  switch/continue line cannot repaint the log. A hidden continuation prints
  nothing (not even a blank line).
- **App bar.** One **Harnesses** button (worst-state dot, enabled count, the tightest quota meter, a failover badge, "until HH:MM" when nothing can run) opens a panel grouped by stack: each live stack shows its members' state dots, headroom meter, earliest reset, the tasks failing over (click opens the task), Refresh, Manage stack… and Swap history (Settings → Harnesses on that stack's history). The rules live once in `src/mainview/lib/harness-bar.ts`; see [app-bar.md](app-bar.md).
- **Webview.** *Settings → Harnesses* is the one page for accounts and stacks (the
  "Stacks" sidebar entry is gone; an old `stacks` deep link opens Harnesses).
  Each stack is a card of its accounts, primary first, with Edit, History and
  Delete; the accounts in no stack follow under "Other accounts". Every account
  row shows: the position chip (no chip for a stack of fewer than two accounts),
  for a stack member a compact 5-hour / weekly **quota meter** from the App-level
  usage map (no extra fetch; dimmed and marked "stale" past 20 minutes, "no
  quota data" without a snapshot), a **cooldown chip** per active row (reason,
  reset, "for <model>", the provider's message as plain text beside it and in a tooltip) with a
  **Clear** action (confirm, naming what it clears — the account-wide chip clears
  only the account-wide row, a per-model chip only that model's; the provider may
  still refuse until its own reset), and **Restore pre-stack config**, offered only
  on accounts listed in `mirrorRestorable` (confirm; a current backup member is
  warned that the next mirror re-applies). The delete-stack confirm says the
  stack's switch history is deleted too. The editor
  sub-page (order, members, mirror mode) keeps the disabled-member and
  same-config-directory blockers (the latter uses the shared spawn precedence of
  `src/shared/harness-config-root.ts`, env-map `HOME` included, lexically — the
  real home is `~` and a process `CLAUDE_CONFIG_DIR`/`CODEX_HOME` is unknown
  there, so the server stays authoritative), asks to confirm a kind change that
  would drop selected members, answers an unchanged Save with "No changes to
  save", sends `expectedUpdatedAt`, and on a mirror-relevant Save calls the
  preview route, showing the preview dialog (per backup: files overwritten or
  removed, keys, what is backed up first, what is kept) **only when `overwrites`
  is true** (a backup or a removal, or a re-pointed account whose old folder's
  records would be dropped). Confirm writes **exactly the draft that was previewed**: a draft
  edited while the dry run was in flight, or after the dialog opened, is previewed
  again instead of being saved unseen. (The editor lives in
  `src/mainview/components/settings/StackEditor.tsx`.) A 409 `stack-changed` toasts "This stack changed elsewhere —
  reloaded" and replaces the draft with the stored copy. The History sub-page
  pages the stack's swap history (`historyReducer`: Refresh supersedes a "Load
  more" in flight and clears its "Loading…", and "Load more" is disabled while a
  refresh runs, so a page is never appended from the old cursor). A save that
  settles after the user left the editor (rail click, Escape, the History
  sub-page) pops back only while that editor's own view is still the one
  showing (`viewAfterSave`, compared by identity, so a reopened editor on the
  same stack is not the one that saved; `stackSavedHandler` builds the
  editor's `onSaved` and reads the current view through the state updater,
  never the render-time one), and `StackEditor` reports its dirty
  state only while mounted, saying "clean" once on unmount, so a late save never
  overwrites another form's dirty flag. *Board and RunPanel:* New Task/TaskCard and the
  task-launch pickers' badges (a not-yet-run task derives its `n/m` from the
  account's stack membership; the badge's cooling mark is model-aware and has an
  `aria-label`; a scheduled switch shows "switch scheduled"); the RunPanel account
  line, **Switch to next account** button (see that section), the picker limited
  to the stack's members, the countdown banner with a **Run now** action (forces a
  cooling account and resets the attempt cap; disabled with "Starting…" while its
  request is in flight) and the swap divider. The exhausted banner also prints
  the earliest reset ("Next reset around …"), one line per member reason
  (`allExhausted.memberReasons`) and an **Open Harnesses** button. A stack
  blocked with nothing a reset can fix (`no-usable-member`, no timer) reads "No
  account in this stack can run this task — fix one in Settings → Harnesses."
  While the retry run itself is
  live the banner reads "Running on <account> after a quota reset (attempt n/3)."
  with no Run now (`src/mainview/lib/harness-stack-banner.ts`). The launch pickers
  (`TaskLaunchPickers`, directly under the Harness picker) say "This account can't start right now — the run starts on the
  next usable account in its stack" instead of a red "not installed" box when
  `stackBackupCanServe`.
- **Launch surfaces**: a launch is never refused client-side on an account
  that is disabled, unavailable or logged out when its stack has a usable
  backup (`stackBackupCanServe`, `src/mainview/lib/stack-launch.ts`): the Git
  issue/PR dialogs gate submit on `effectiveLaunchable`, the pipeline
  preflight (`resolvePipelineLaunch`) returns ready, and a hint says the run
  starts on the next usable account — the core's `startTask` makes the move.
- **One-account stacks**: a stack with fewer than two members is inert, so no
  surface shows an `n/m` position or "fails over" copy for it (webview, CLI,
  TUI, notifications); the card badge shows only a live state word. The rule
  lives once in `stackPositionText` (`src/shared/harness-stack.ts`), which the
  CLI and the webview's `stackPositionFor` both use. The app bar is stricter:
  it treats a stack as live only with two or more **enabled** members
  (`buildHarnessBarModel`, [app-bar.md](app-bar.md)).
- **Notifications**: `harness-swap` is a quiet kind and its text omits the
  `(n/m)` position for a stack of fewer than two accounts (webview toast,
  headless core and CLI `--notify`, all by the one-account rule above);
  `blocked` with a stack
  reason reads "Stack out of quota" / "No usable backup account" (webview,
  headless core, TUI and CLI `--notify`). The old run's failed settle is
  silent for both `harness-swap` and `harness-exhausted`
  (`runStatusToastKind`, `src/mainview/lib/run-status-toast.ts`).
- **Pipelines**: a step's `run-status` with `reason: "harness-swap"` or
  `"harness-exhausted"` is non-terminal; the successor's settle is the step's
  outcome, and the retry's `running`/settle events clear the step block. A
  harness-stack successor (`origin: "harness-swap"`) is the same execution, not
  a user turn: it never resumes a stopped step. A pipeline Stop counts a step
  waiting on an armed stack retry as something it can stop and cancels the
  timer, so nothing fires after the Stop.
- **Bundles**: stacks are machine-local and are not exported.

## Known limitations

- A mirrored marketplace clone loses its `.git` metadata: the repository can
  carry a remote URL with an embedded access token, so it is never copied. The
  plugin payload still works; a git-based marketplace update on a backup
  re-clones instead of fast-forwarding.
- A stack deleted mid-turn (or an inert 0/1-member stack) takes the
  **lone-account** path on purpose: the limit is recorded as a normal run
  failure, the card returns to `ready`, and a status line reads "account
  limit reached (<usage limit|rate limit|out of credits>)". Nothing is hidden — `agetor show`/`logs` still carry the
  failed run and the message — but the card does not block, because a lone
  account has never blocked on a quota notice (Claude's own auto-continue keeps
  the turn alive). Re-create/re-enable the stack before the next Run to resume
  failover.
- A Claude **built-in** account (no pinned config dir) uses the unsuffixed
  keychain item, so a logout of that account cannot be detected at pre-flight
  (its login evidence is "unknown", never "logged out"). Stack pre-flight login
  evidence for a pinned account reads its own config directory
  (`~/.claude*` / `CLAUDE_CONFIG_DIR`): `.credentials.json`, the credential in
  its `settings.json` `env` or `harness.env` map, or an `apiKeyHelper`-style
  login (`apiKeyHelper`, `forceLoginOrgUUID`, `awsCredentialExport`,
  `awsAuthRefresh`, `gcpAuthRefresh`). On **macOS** a pinned account keeps its OAuth login in the keychain,
  not in a file, so when none of those is present the core asks the keychain
  whether the item exists — existence only, never the secret:
  `/usr/bin/security find-generic-password -s "Claude
  Code-credentials-<first 8 hex of sha256(CLAUDE_CONFIG_DIR as given, NFC)>"`
  (or of `CLAUDE_SECURESTORAGE_CONFIG_DIR` when set), without `-w`, run as an
  async `coreSpawn` (2 s kill), single-flight per service, cached 60 s: found →
  logged in, missing (exit 44) → logged out, any error → unknown. Readers never
  block the main thread: they get the cached (or stale) value, or unknown until
  the first lookup lands, and trigger a background refresh. Test seams:
  `setLoginEvidenceDepsForTests` (`keychainProbe`, `securityRunner`) and
  `settleKeychainProbesForTests` (under `NODE_ENV=test` with no seam the probe
  reports "no item"). A Codex account whose
  `config.toml` sets `cli_auth_credentials_store = "keyring"|"auto"` and has no
  `auth.json` is "unknown" too. A Bedrock/Vertex/custom-provider setup (or a
  custom endpoint) fails **open** — it is never reported as logged out — in
  any of those scopes, including a **process-level** selector that every spawn
  inherits; a Codex `config.toml` that is present but unreadable fails open the
  same way. Such an account still cannot be verified, so use accounts with
  their own config directory for a train.
- **Cloud credential env keys are login evidence only with a selector.** For
  Claude, an `AWS_*`, `BEDROCK_*`, `AZURE_*`, `VERTEX_*` or
  `GOOGLE_APPLICATION_*` credential key (account env map, process env or
  `settings.json` `env`) counts only when a provider selector
  (`CLAUDE_CODE_USE_BEDROCK` / `_VERTEX` / `_FOUNDRY`) is truthy **in the same
  scope**, and then as "unknown" (`null`), never "logged in": a key left over
  from the user's other tooling says nothing about Claude. Without a selector
  the key is ignored (and the process-key warning does not name it). The
  direct `ANTHROPIC_*` / `CLAUDE*` keys still count as a login.
- **An orphaned copy outside the account's current root waits.** A kept file
  whose account was re-pointed elsewhere is retried by every sweep and removed
  once the root points back; until then it stays on disk and on record. Deleting
  the account drops its orphan records, but a file outside the account's
  current root stays on disk, now unrecorded: the core never removes a file
  outside an account's current root.
- **A backup's own edit to something the mirror owns loses to the primary**
  (the primary wins), reversibly: it is saved first and Restore brings it
  back, but it is not preserved in place.
- **What the primary dropped before the first copy by this version can stay on a
  backup.** An earlier version did not record which parts of a merged value it wrote, so a member of
  a `settings.json` object, an install record beside another one, a marketplace's
  `autoUpdate` or a skill switch that the primary dropped between the last copy by that
  version and the first one by this version that brings the file (a change in the extensions manager copies only
  the files it touched) cannot be told from the backup's addition. It is kept
  and saved as the backup's own (with a warning when nothing of the entry is left on the primary), and has to be removed there by hand. Not so, while
  nobody changed the entry since, for a marketplace's address, a status line's command or a plugin's only install, nor for a value that is one
  part or a part that equals the saved one.
- **Where the first account and the saved original both have such a part with another value**, the one in
  place counts as the primary's and the saved one as the backup's own, unless the backup changed
  anything in that entry since: then the one in place is the backup's own.
- **What an earlier version copied and the primary changed since is taken for the
  backup's own**, once per file, at the first copy by this version that brings it: a part with no
  saved original whose value is no longer the primary's, and a marketplace's address once
  Claude refreshed that marketplace on the backup (that version's hash is of the refresh
  time too). It may be the backup's own, so the copy asks before it replaces it and saves it;
  when the primary drops it later, or at a Restore, that old value is back
  on the backup and has to be removed there by hand.
- **Going back to an earlier version and forward again** can leave a plugin's
  install record or a marketplace record of the stack on a backup after the primary
  removed it: the earlier version takes a record whose refresh time moved for an
  edited one, and saves it as the backup's original. Nothing says so.

## Risks

- A mid-turn resume may repeat a tool whose result was lost. Accepted by the
  owner; the continuation prompt says not to repeat completed steps.
- A false limit classifier burns a backup. The negative table is the mitigation.
- A backup with a lower plan/model cannot run the task's model; selection skips
  a known-excluding catalog and an unknown catalog fails open.
- A profile-bound task's frozen snapshot still names the original account while
  `task.agent` moves. Same-kind stacks keep the prompt kind and model valid.
- Mirror/copy latency makes the swap gap seconds; the task stays `running` and
  the copy is cooperative.
