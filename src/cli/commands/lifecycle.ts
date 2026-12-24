import { getClient, type Flags } from "../context.ts";
import { usageError } from "../usage.ts";
import { resolveTask } from "../resolve.ts";
import { runControl, resumableRunId } from "../run-logic.ts";
import { c, out, printJson } from "../output.ts";
import { resolveRefs, warnMissingRefs } from "../refs.ts";
import { appendReferences } from "../../shared/refs.ts";
import { discoveredExtensionNames, filterUnresolvedRefs, warnUnresolvedRefs } from "../at-warn.ts";
import { findAtTokens } from "../../shared/at-refs.ts";
import { escapeControlChars, escapeFreeText } from "../../shared/terminal-text.ts";
import { queuedStartText } from "../../shared/crew.ts";
import { importedSessionOf } from "../../shared/imported-session.ts";
import type { Task, TaskTeardownPreview } from "../../shared/types.ts";

/** The `agetor start` refusal for a task imported from a session started
 *  outside Agetor — the same copy as the core's `imported-session` 409,
 *  checked client-side so no request is sent. */
export function importedStartRefusal(task: Pick<Task, "importedClaude" | "importedOpencode">): string | null {
  const imported = importedSessionOf(task);
  if (!imported) return null;
  return imported.kind === "opencode"
    ? "imported OpenCode session — send a message to continue"
    : "imported Claude session — send a message to continue";
}

export async function cmdStart(args: string[], flags: Flags): Promise<void> {
  const ref = args[0];
  if (!ref) throw usageError("start");
  const client = await getClient(flags);
  const task = await resolveTask(client, ref);
  const short = task.id.slice(0, 8);
  if (task.archivedAt != null) {
    throw new Error("task is archived — unarchive it in the app before running");
  }
  const importedRefusal = importedStartRefusal(task);
  if (importedRefusal) throw new Error(importedRefusal);
  // Match the dashboard Run button: only a not-yet-run (or failed/cancelled)
  // task is runnable. Active tasks are Stop; finished tasks are continued by
  // sending a message (the app resumes rather than starting a fresh run).
  const control = runControl(task);
  if (control === "stop") {
    // A pipeline (parent) task never has a run of its own to answer or
    // message — its steps do — so point at the pipeline-level controls
    // instead of the generic cancel/answer/send trio (M-CLI2).
    if (task.pipelineId) {
      throw new Error(
        `pipeline is already ${task.column === "blocked" ? "blocked" : "running"} — stop it with ` +
          `'agetor cancel ${short}', or retry its blocked/cancelled step(s) with ` +
          `'agetor pipeline retry ${short}'`,
      );
    }
    throw new Error(
      `task is already running — stop it with 'agetor cancel ${short}', ` +
        `answer with 'agetor answer ${short}', or continue with 'agetor send ${short} <message>'`,
    );
  }
  if (control === "open") {
    throw new Error(
      `task already has a run — continue it with 'agetor send ${short} <message>'. ` +
        "Agetor resumes the conversation rather than starting a fresh run, matching the app.",
    );
  }
  const res = await client.startTask(task.id);
  if (flags.json) return printJson(res);
  if (res.queued) {
    out(`${c.yellow("○")} ${c.dim(short)} is ${queuedStartText(res.position)} ${c.dim(`(leave the line: agetor cancel ${short})`)}`);
    return;
  }
  if (res.unresolvedRefs?.length) {
    const extensionNames = await discoveredExtensionNames(client, task);
    let tokens = res.unresolvedRefs;
    if (task.issueUrl) {
      // A started task's prompt is whatever `task.prompt` already holds — for
      // an issue-seeded task that's the composed thread body, and the CLI has
      // no record here of any user-typed portion to `restrictTo` against the
      // way `agetor add --issue` does (it captures `userTypedPrompt` before
      // composition, at create time; by `start` time that distinction is
      // gone). Heuristic instead of a `restrictTo` restriction: a real
      // file/dir path virtually always carries a `/` or a `.` (extension)
      // somewhere in it, while an issue-thread `@mention` (`@octocat`,
      // `@some-org`) is a bare word with neither — drop those, on top of the
      // extension-name exemption every path shares below. Plain (non-issue)
      // tasks get no such heuristic: nothing composes third-party mentions
      // into their prompt.
      tokens = tokens.filter((raw) => {
        const token = findAtTokens(raw)[0];
        return !token || token.path.includes("/") || token.path.includes(".");
      });
    }
    warnUnresolvedRefs(filterUnresolvedRefs(tokens, { extensionNames, restrictTo: null }));
  }
  if (res.pending) {
    out(
      `${c.yellow("▸")} starting ${c.dim(short)} — run ${res.runId.slice(0, 8)} ` +
        c.dim("(agent launch still in progress; check `agetor logs " + short + "`)"),
    );
  } else {
    out(`${c.cyan("▸")} started ${c.dim(short)} — run ${res.runId.slice(0, 8)}`);
  }
}

export async function cmdSend(args: string[], flags: Flags): Promise<void> {
  // Pull `--ref <path>` flags out; the remaining positionals are <id> <message…>.
  const refPaths: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--ref") {
      const v = args[++i];
      if (v) refPaths.push(v);
    } else {
      rest.push(args[i]!);
    }
  }
  const ref = rest[0];
  const message = rest.slice(1).join(" ").trim();
  if (!ref || (!message && refPaths.length === 0)) throw usageError("send");

  const client = await getClient(flags);
  const task = await resolveTask(client, ref);
  const short = task.id.slice(0, 8);
  if (task.archivedAt != null) {
    throw new Error("task is archived — unarchive it in the app before sending");
  }
  // Match the run panel: a pending question blocks sending — answer it first.
  if (task.pendingInteractionCount > 0) {
    throw new Error(`task is waiting for an answer — respond first with 'agetor answer ${short}'`);
  }
  // Resolve the run to send to the same way the app does: the live run, else
  // the most recent one so the backend can resume the session. Only fetch the
  // run list when there's no live run — resumableRunId ignores it otherwise.
  const runs = task.runId ? [] : await client.getRuns(task.id);
  const runId = resumableRunId(task, runs);
  if (!runId) {
    throw new Error(`task has no run yet — start it first: agetor start ${short}`);
  }
  // Inline any --ref paths into the message (absolute, so the agent finds them);
  // claude attaches image paths. Same plumbing as the app's send box.
  const refs = resolveRefs(refPaths);
  warnMissingRefs(refs);
  const body = refs.length ? appendReferences(message, refs) : message;
  const res = await client.sendInput(runId, body);
  if (!res.delivered) throw new Error(res.reason ?? "message was not delivered");
  // `--json` mode carries the server's raw `unresolvedRefs` in `res` as-is —
  // this discovery-filtered, human-phrased warning is a plain-mode nicety.
  if (flags.json) return printJson(res);
  if (res.unresolvedRefs?.length) {
    // `discoveredExtensionNames` is already fail-open (a discovery failure
    // must not fail an already-delivered send — falls back to no exemptions,
    // over-warn rather than crash).
    const extensionNames = await discoveredExtensionNames(client, task);
    warnUnresolvedRefs(filterUnresolvedRefs(res.unresolvedRefs, { extensionNames }));
  }
  const refNote = refPaths.length ? c.dim(` (+${refPaths.length} ref${refPaths.length > 1 ? "s" : ""})`) : "";
  if (res.pending) {
    out(
      `${c.yellow("→")} accepted by ${c.dim(short)}${refNote} ` +
        c.dim("(the session is still getting ready; the app reports the delivery outcome, including when a failed message could not be restored to the task's backlog)"),
    );
  } else {
    out(`${c.green("→")} sent to ${c.dim(short)}${refNote}`);
  }
}

export async function cmdCancel(args: string[], flags: Flags): Promise<void> {
  const ref = args[0];
  if (!ref) throw usageError("cancel");
  const client = await getClient(flags);
  const task = await resolveTask(client, ref);
  if (task.crewQueuedAt) {
    const res = await client.unqueueTask(task.id);
    if (flags.json) return printJson(res);
    out(res.removed ? `${c.yellow("■")} ${c.dim(task.id.slice(0, 8))} no longer waits` : c.dim("it had already left the line"));
    return;
  }
  // A pipeline (parent) task never carries its own `runId` — only its hidden
  // step tasks do, one at a time — so the generic `!task.runId` check below
  // always fails for one even while its run is genuinely active (`column`
  // mirrors `pipelineRun.status`). Route it to the pipeline cancel route
  // instead, which stops every currently-active step execution.
  if (task.pipelineId) {
    const res = await client.cancelPipeline(task.id);
    if (flags.json) return printJson(res);
    out(`${c.yellow("■")} cancel requested for ${c.dim(task.id.slice(0, 8))}`);
    return;
  }
  // Stop is only meaningful while active (running/blocked) — same as the app.
  if (runControl(task) !== "stop" || !task.runId) {
    throw new Error("task is not running");
  }
  const res = await client.cancelRun(task.runId);
  if (flags.json) return printJson(res);
  out(`${c.yellow("■")} cancel requested for ${c.dim(task.id.slice(0, 8))}`);
}

export async function cmdRm(args: string[], flags: Flags): Promise<void> {
  const positionals = args.filter((a) => !a.startsWith("-"));
  const ref = positionals[0];
  const yes = args.includes("--yes") || args.includes("-y") || flags.json;
  if (!ref) throw usageError("rm");
  const client = await getClient(flags);
  const task = await resolveTask(client, ref);
  // Read BEFORE deleting: the preview names every branch the delete removes
  // (`task.branch` plus a drifted worktree's live branch). `null` = an older
  // core without the route — fall back to the generic wording.
  const preview = await client.getTeardownPreview(task.id);
  if (!yes) {
    out(
      c.yellow(
        `refusing to delete without --yes. Would delete "${escapeFreeText(task.title)}" (${task.id.slice(0, 8)}) ` +
          `and ${teardownPhrase(preview, task)}.`,
      ),
    );
    process.exitCode = 1;
    return;
  }
  await client.deleteTask(task.id);
  if (flags.json) {
    return printJson(preview
      ? {
          deleted: task.id,
          branches: preview.branches,
          ...(preview.repositories && preview.repositories.length > 0
            ? { repositories: preview.repositories.map((r) => ({ name: r.name, branches: r.branches })) }
            : {}),
        }
      : { deleted: task.id });
  }
  const removed = preview && preview.branches.length > 0 ? ` and ${teardownPhrase(preview, task)}` : "";
  out(`${c.red("✗")} deleted ${c.dim(task.id.slice(0, 8))}${removed}`);
}

/** The exact branches the delete removes, from the core's preview — or, with
 *  no preview (an older core), the task row's own view: its worktree + branch,
 *  naming the last-seen drifted checkout as a branch it may also remove (the
 *  core's exclusions can't be applied here). Escaped, since branch names are
 *  user/agent-controlled text. */
export function teardownPhrase(
  preview: TaskTeardownPreview | null,
  task: Pick<Task, "branch" | "checkoutBranch">,
): string {
  if (!preview) {
    const drifted = task.checkoutBranch && task.checkoutBranch !== task.branch ? task.checkoutBranch : null;
    const base = task.branch ? `its worktree + branch ${escapeControlChars(task.branch)}` : "its worktree + branch";
    return drifted ? `${base} (and possibly ${escapeControlChars(drifted)}, the branch it was last on)` : base;
  }
  // Multi-repository rows: name each repository's own removals, so the preview
  // matches what delete actually does per repository (the top-level `branches`
  // union alone loses which repo owns which name).
  // Present only for a multi task — also one left with a single repository
  // (issue #291) — so presence, not a count, decides.
  const repos = preview.repositories;
  if (repos && repos.length > 0) {
    const parts = repos.map((r) => {
      const names = r.branches.map((b) => escapeControlChars(b));
      return `${r.name}: ${names.length > 0 ? names.join(", ") : "no branches"}`;
    });
    return `its ${repos.length === 1 ? "worktree" : "worktrees"} + per-repository branches (${parts.join("; ")})`;
  }
  const names = preview.branches.map((b) => escapeControlChars(b));
  if (names.length === 0) return preview.source === "none" ? "no worktree or branches" : "its worktree (no branches)";
  return `its worktree + ${names.length === 1 ? "branch" : "branches"} ${names.join(", ")}`;
}
