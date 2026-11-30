# RunPanel: one long-lived instance, per-task reset, connection budget

> Moved from `CLAUDE.md`, where this was the `RunPanel` bullet of “Things that will trip you up”. Index of all subsystem docs: the [Topic map in CLAUDE.md](../../CLAUDE.md#topic-map).

`RunPanel` is ONE long-lived instance — `App.tsx` passes **no** `key` to it, and never has (the draft-persistence and open/close-animation machinery depend on the single instance).
The send box (the dock at the bottom of the task view) is one composer: the toolbar row holds the Extensions picker, the actions (Save for later, Commit & push, Create all PRs, Create PR, Resolve Conflicts — `size="sm"`, wrapping on a narrow panel) and **Send** at its end (`toolbarEnd`); the read-only bars (pipeline parent, archived, background agent) are `Notice tone="muted"`. The keys are unchanged: Enter sends (or stashes when the task can't send), Shift+Enter inserts a new line, Cmd/Ctrl+Enter also sends, and Enter with the `/` or `@` autocomplete open picks the suggestion and sends nothing. See [task-launch-ui.md](task-launch-ui.md).

Switching tasks is a prop change, so every per-task piece of `RunPanelBody` state must be reset in the `[task.id]` reset effect (`events`, `runs`, `runsLoaded`, `interactions`, `subagentList`, `sending`/`sendHint`, `backlogBusy`, `resolvingConflicts`, `rebuildBusy`, `resumeBusy`, `cancelAutoBusy`, `prStatus*`, `gitStatus`, search state, the stream-ready gate); two children that own their own per-task state are keyed instead (`<BacklogTray key={`backlog-${task.id}`}>`, `<TerminalsSection key={`terminals-${task.id}`}>`, the latter so `TerminalView` remounts and closes the previous task's terminal sockets).
Those keys are namespaced on purpose: both are siblings in the same `RunPanelBody` children list, sibling keys share one namespace, and React's keyed reconciliation keeps a single old fiber per key — when both carried a bare `key={task.id}` the tray's fiber shadowed the terminal section's, so every re-render on the reconciler's map-based slow path while the tray was mounted (any task with a saved draft; in practice every re-render, because the normally-`false` `{searchOpen && …}` child breaks the fast path) mounted a fresh `TerminalsSection` and never deleted the old one, stacking dozens of collapsed TERMINAL rows that each held a live `TerminalView`.
The invariant is broader than `task.id`: no two children of `RunPanelBody`'s fragment may share a key, so every keyed child there carries its component's name — `<PlanDialog key={`plan-${openPlan.id}`}>` is the third (`docs/plans/terminal-section-duplication.md`; regression test in `e2e/task-switch-during-restore.spec.ts`).
Adding new per-task state without a reset line here leaks it into the next task the user opens.
On a switch the panel opens the task's event stream (`openEventStream`, `/tasks/:id/events`) BEFORE its one-shot fetches, renders a `Loading messages…` skeleton (`data-testid="transcript-loading"`) until the first `listRuns` lands, and defers git-status / PR-mergeability until the stream's `replay_meta` frame (or 400 ms) — because WKWebView caps HTTP/1.1 connections per host at ~6 and two of them are permanent SSE channels, a burst of requests (or one long-held one) starves the stream; see `docs/plans/task-details-blank-while-session-restores.md`.
The 2 s polls (`listRuns`, `listSubagents` in the panel; `refreshAgents` in `App.tsx`) skip a tick while their previous request is still in flight.
The board's task list is not one of them any more: `App.tsx` refreshes it through `lib/task-delta-client.ts` (`GET /tasks?delta=1&since=<cursor>`), on a `tasks-changed` event of the existing global stream and on a safety poll of 15 s (2 s while that stream is down). The client never overlaps two fetches, and an answer fetched under another filter is discarded. A task that vanishes from the list closes the panel as before, a first fetch never counts as a vanish, and the open task, the open pipeline run, the open diff and the context-menu task still ride in `keep` ([core-responsiveness.md](core-responsiveness.md#delta-and-push-the-boards-task-list)).
`RunsList` renders nothing until `runsLoaded` (no `No runs yet for this task.` flash while the first `listRuns` is in flight).
A dropped task stream reconnects with `Last-Event-ID` and resumes: the subscription drops frames at or below its highest accepted server id before the deduper; a `snapshotRequired` meta resets the subscription in the meta handler, before the fresh rows arrive (`buffer.discard()`, a new deduper and high-water mark, events / `loadedDbIdsRef` / `prevEventIdRef` cleared, `earliestId`/`hasMore` replaced rather than merged, the JSONL splice dropped and re-run through the `rebuildEpoch` dependency of the auto-rebuild effect, a muted `transcript-gap-notice` line)
— `nextEventIdRef` is deliberately NOT reset, so client ids stay monotonic for `rebuilt-mask.ts`; and every `replay_meta` after the first refetches pending interactions (merged by `src/mainview/lib/interaction-refetch.ts`, so a card that lands or resolves over SSE while the request is in flight isn't lost or revived) and kicks the runs/subagents polls, because `interaction`/`subagent` lifecycle frames are live-only and a drop misses them.

The panel also fetches the pending interactions once when it opens a task, for cards raised before its stream subscribed; the stream never replays those. A failed fetch is retried after 0.5, 1, 2, 4 and 8 s (`bootstrapPendingInteractions` in `src/mainview/lib/merge-pending-interaction.ts`), stopped on a task switch or unmount, and merged with `mergePendingInteractionSnapshot` so live facts win. Before that, one failed fetch hid the card until the stream next reconnected, and a turn waiting on a person (every Antigravity permission) waited on a card nobody could see.
On the server side the replay no longer hides a rewrite: a live frame at or below the replay boundary is dropped as a duplicate only when the replay sent that same id with the same data, so OpenCode's in-place `tool_use` rewrites still reach a panel that opened mid-turn or resumed (`server-events-replay-dedup.test.ts`; [core-responsiveness.md](core-responsiveness.md)).

## Harness stacks

The task header shows the active account with its position (`2/3`; no
position for a stack of fewer than two accounts, which is inert), a
"Switching to …" line while `harnessState.pendingSwap` is set, and an
all-exhausted banner with a live countdown (reset on `task.id`) and a **Run
now** action. While the retry run itself is live (`allExhausted.inFlight` or
the card is `running`) the banner reads "Running on <account> after a quota
reset (attempt n/3)." and offers no Run now (`harnessStackBannerView`,
`src/mainview/lib/harness-stack-banner.ts`). A same-kind account switch in the
account picker PATCHes only `{ agent }`, so mode, model, effort, speed and Max
mode survive; a cross-kind switch resets them to the kind defaults
(`agentSwitchPatch`). In sticky-user-message mode the hidden continuation does
not open a section. A `status`
event with the `harness-swap:` prefix renders as a divider carrying the exact
notice plus `(2/3)`; a `user` event that is exactly the hidden
`<harness-stack-continuation>` wrapper renders nothing. The panel takes an
optional `stacks` prop and, new in the fix round, `limitStates` (cooldown rows,
one per account and model) and `onOpenSettingsHarnesses`; no extra fetch is made
(App's `reconcileById` keys cooldown rows by account **and** model). See
[harness-stacks.md](harness-stacks.md).

The fix round added three pieces of per-task state in the harness-stack
children. None is cleared by the `[task.id]` reset effect: each is **tagged with
the task id it belongs to** and only counts while `task.id` still matches, so
switching tasks mid-request neither shows the previous task's disabled button
nor loses the request:

- `HarnessStackBanner`'s `runningNowFor` (the Run now in-flight guard: the
  button is disabled and reads "Starting…" until `onRunTask`'s promise settles);
- `SwitchAccountControl`'s `busy` (`{ taskId, op: "switch" | "cancel" }`, the
  Switch to next account / Cancel guard; the scheduled state itself is not local,
  it reads `task.harnessState.scheduledSwitch`, so a reload or a CLI request
  shows the same thing; an archived task is offered no switch, but a switch
  still scheduled on one keeps its Cancel; a Cancel that lands while the scheduled switch (or a "Switch to next
  account" move) is being applied gets the core's 409 `busy` and toasts "Couldn't switch
  account: the switch is already under way", through
  `switchAccountFailureToast`; a Cancel while another switch, such as a
  same-stack PATCH, holds the claim drops the request as usual);
- `TaskDetails`'s `switchingAgentFor` (the account picker is disabled with a
  "Switching…" note while the awaited same-stack PATCH copies the transcript;
  `TaskDetails` is rendered by `RunPanelBody`).

New per-task state in these children should follow the same tagging, or get a
reset line. For a task in a stack of two or more accounts the account picker
lists only the stack's members (`stackPickerOptions`); its cooling marks are
recomputed on a 30 s `pickerNow` tick (`TaskDetails` state) (only while `limitStates` is non-empty,
cleared on unmount), so an expired cooldown stops reading "cooling" without a
new payload. The non-editable Harness row shows the account's label. A completed account PATCH or switch calls
`onTaskFieldsChanged` with only the fields it owns (`agent`, `harnessState` and,
for a PATCH, mode/model/effort/speed/Max mode), so the panel shows the new
account before the next 2 s poll.

## Multiple repositories in one task

A task created against two or more repositories stores `Task.repositories[]` and runs at a per-task workspace root with one linked worktree per repository; the feature is [multi-repo-tasks.md](multi-repo-tasks.md). A single-repository task's panel is unchanged. The panel decides multi with `isMultiRepoTask(task)`, never a count, so a multi task left with one repository after a removal keeps its tab, per-repository status and PR, terminal selector and workspace root.

The repository tabs at the top of the panel select the active entry; the header "View PR" link, mergeability/Resolve Conflicts, the PR head and the terminal cwd all follow that entry (`task.prUrl` stays null for a multi task). New terminals default to the workspace root (where the agent runs and sees every repository); the terminal section's own selector — and the repository tab — can point the next shell at one repository's worktree instead (existing tabs keep their cwd). "Create all PRs" only walks entries without a `prUrl` that are pushed/synced, using each repository's live checkout as the PR head (drift is tolerated, never corrected), so a retry after a partial failure never duplicates a PR.

Per-task state the multi surfaces add, and how each survives a task switch:

- **Repository tab** (`repoTab`) is local state with a reset line (`setRepoTab(null)`) in the `[task.id]` reset effect. The active repository is `selectedRepositoryName(task, repoTab)` (the selection while that repository is still on the task, else the first one). When a removal takes the selected repository away, an effect keyed on the repository names drops `repoTab` back to `null`, so the header, the active status and the next terminal's cwd follow the first remaining repository; `DiffDialog` re-validates its own tab the same way. A tab whose git status comes back `ignored` (its checkout or source is missing or unreadable) carries a warning icon and tooltip (`repositoryProblem`).
- **Task details never push the send box below the fold.** The `<details>` sits inside `task-details-scroll`, a scroll container capped at `45vh`. A flex item that scrolls has no content-sized minimum, so when the panel runs out of height this block shrinks and scrolls first, and the composer stays on screen (`e2e/multi-repo-task.spec.ts`, 640 px tall window). Its Speed row uses the compact `SegmentedControl size="xs"`.
- **Repository details and removal.** `TaskDetails` (the task details list, which is not remounted per task) shows a Repositories row for a multi task, one block per repository (path, branch and drift, base as `<branch> · <short sha>`, checkout or "not created yet", and one `head → base` link per pull request that opens the in-app PR view, `task-details-repo-pr-<repo>-<n>`), each with a "Remove from task" action behind a confirm (`src/mainview/lib/repo-removal.ts`). Its busy marker `removingRepo` is stamped with the task id (`{ taskId, name }`), so a switch to another task mid-request can't leave that task's buttons disabled, and no reset line is needed. On success it merges only `repositories`, `issueRepoPath` and `multiRepo` from the returned task (`removalMergeFields`, through `onTaskFieldsChanged` by id), so a concurrent optimistic patch isn't reverted; the core's refusal message is shown as a toast. The webview client is `api.removeTaskRepository(taskId, name)`, sent with `retry: false` (a replay after a lost answer would 404 on the repository it already removed).
- **"Create all PRs"** opens a confirm list, `CreatePrsDialog` (mounted with `key={`create-prs-dialog-${task.id}`}`; its `createPrsOpen` flag, the single chip's `chipBusy` and the header PR menu (`prMenu`) each have a reset line in the `[task.id]` effect). The list is one row per pull request: a checkbox, `head →` a native `<Select>` of the remote's branches (a native select, because a popover inside a dialog would need the Escape / `data-popover-open` contract), the title, a collapsed description, and hints (the other base candidate, "no proposal found"). Its rows come from `buildPrPlan` ([multi-repo-tasks.md](multi-repo-tasks.md#pull-requests-titles-bodies-and-bases)); nothing is created until the user presses Create. The button shows on a multi task when any repository's live head has no PR, or a proposal names another branch; on a single-repo task only when two or more branches could open one. Proposals are parsed only while the task is idle, memoized on the event list, and each repository's forge identity is read from a module cache (`provider-info-cache.ts`), so a render never makes a request. The cache is stale-while-revalidate: an expired identity is still served (a link-matched proposal head must not drop out of the button gate after five minutes) while the next git-status tick refetches it, and a failed refresh keeps the last good identity.
- **The walk is not panel state**, so it has no reset line: `runPrBatch` (`src/mainview/lib/pr-plan.ts`) claims a module registry in `multi-repo-ui.ts` keyed by task id (`beginPrBatch`/`endPrBatch`, read through `useSyncExternalStore(subscribePrBatches, …)`). A switch away and back still shows the walk running, and a second press while one runs does nothing. The store also remembers each head a walk opened a PR for (`markPrOpened`, keyed by task, repository and head; `prOpenedInSession`), so a press before the board poll delivers the stamps can't re-target them. A forge's "already exists" answer shows as "already open" (with the PR's URL when the forge's own lookup found it) rather than a failure, and is not stamped. After the walk the panel fetches the task and merges `prs`, `prUrl` and `repositories` (`onTaskFieldsChanged`, by id, safe after a switch).
- **Header "View PR".** The header follows the live-head PR, else the first (`headerPr`); mergeability and Resolve Conflicts use it. With two or more PRs in scope the button opens a `<ContextMenu>` (portaled to `document.body`, since the panel's `<aside>` is transformed) listing `View PR: <head> → <base>`.
- **Single "Create PR" chip.** Offered while the live head has no PR. A click plans the live head only (the same attribution and base choice) and opens the composer with the proposal's title and description and its base (`GitHubPullPrefill.base`); a failed plan opens it unprefilled. The commit & push prompt asks the agent for a `Base:` line and a link targeting it.
- **Fake marker for e2e.** `__agetor_fake_claude_pr_proposal__:<base64url template>` (`agents.ts`, `FAKE_CLAUDE_PR_PROPOSAL_PROMPT_MARKER`) makes the fake claude driver print one assistant reply: the template with `{{branch}}` (the task's branch) and `{{branch:<repo>}}` (that multi-repo entry's branch) resolved at spawn time; a malformed template emits `fake pr proposal: bad template`. Combined with `__agetor_fake_claude_handoff__` (a pipeline step), the proposal prints as its own assistant chunk ahead of the handoff, on turn 1 only. `e2e/multi-repo-task.spec.ts` keeps a literal copy of the marker.
- **"Resolve Conflicts — Sent to agent"** is keyed by repository tab: `resolveConflictsSentKey` holds `resolveConflictsKey(multiRepo, activeRepo)` (`repo:<name>`, or `""` for a single task), the confirmation and its lockout apply only while that same key is showing, and the reset effect sets it to `null`.
- **Open folder.** A never-started multi task has no workspace on disk (`worktreePath` is null), so the working-folder button explains that instead of opening (`openFolderUnavailableReason`).
- **Connection budget.** The multi-repository `@` listing and capability discovery are one request per repository, at most two in flight, and both wait for this task's event stream (`awaitStreamReady(task.id)`, bound to the task id like `TerminalsSection`'s gate) so a switch never queues the stream behind them. The git-status poll stays one batched request for every repository.
- **Terminals.** With no repository tab chosen (`repoTab` is null after a switch) a new terminal opens at the workspace root (owner decision, grill #19); choosing a tab, or the terminal section's own selector, points the next shell at that repository's checkout. `TerminalView` gets the repository names only for a multi task (their presence, not a count, shows the selector) and ignores a selected name that is no longer on the task, so a removal falls back to the workspace root.

## Phone attached banner

A phone's terminal ([remote-gateway.md](remote-gateway.md) § The phone terminal) is a second tmux client on the task's session, so the Mac must be able to see it and end it. `RunPanel` renders `PhoneAttachedBanner` (`components/kanban/PhoneAttachedBanner.tsx`) under the header for the open task: "Phone attached to <task>", the phone's name as plain text and a **Detach** button that calls `api.detachPhoneTerminal(taskId)` (`DELETE /tasks/:id/phone-terminal`; it kills only the phone's tmux client, never the session). The state is not in `RunPanelBody`: it lives in the module store `lib/phone-terminal.ts` (a pure reducer, keyed by task id, one phone per task), fed by `App.tsx`'s single `subscribeAppEvents` handler (`phone_terminal` events) and seeded once from `GET /remote-access` (`attachedTerminals`; a snapshot never overrides a task a live event already spoke about). The banner is keyed `phone-banner-${task.id}` so its `busy` flag resets on a task switch, and it reads the store by the open task's id, so switching tasks shows only that task's banner. The same handler turns `remote_action` events into a toast ("Plan approved from Ana's iPhone", `remoteActionToast` in `lib/remote-access-store.ts`) and tells Settings › Remote access to refresh.

